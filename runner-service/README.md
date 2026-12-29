# Runner Service

Generic agent runtime service. A single FastAPI image that adapts to one
of several agent backends, selected at startup via the `RUNNER_TYPE`
env var.

## Backends

| `RUNNER_TYPE` | Backend                            | LLM agent | OAuth login |
| ------------- | ---------------------------------- | --------- | ----------- |
| `claude-code` | Claude Code CLI (Anthropic)        | yes       | yes (PKCE)  |
| `openclaw`    | OpenClaw CLI                       | yes       | no          |
| `hermes`      | Hermes CLI                         | yes       | no          |
| `opencode`    | OpenCode CLI (opencode.ai)         | yes       | no          |
| `gemini`      | Google Gemini CLI                 | yes       | no (native CLI login only) |
| `vibe`        | Mistral Vibe Code CLI              | yes       | no          |
| `sandbox`     | No LLM — exec/file ops only        | no        | no          |
| `mock`        | Hard-coded canned responses (test) | simulated | no          |

`claude-code` is the default if `RUNNER_TYPE` is unset.

## Native CLI logins

Agents with the same PulsarTeam owner and CLI reuse the login on their next
launch. A running terminal keeps its current session. Claude Code and Codex
use their dedicated OAuth stores. Vibe, Gemini, OpenCode, Hermes, OpenClaw and
Aider use the internal runner-config auth endpoint. Their credentials are
encrypted in `runner_configs` under the user scope. The API checks the current
agent owner and rejects writes from superseded sessions.

The runner restores credentials into each agent's private HOME before starting
the CLI. It watches for token changes during terminal and headless runs and
checks again on exit. Only provider keys and native auth data are shared. Model choices,
MCP configuration, project trust and other environment settings stay with the
agent. Existing agent-scoped credentials are imported when that agent first
starts if the owner has no login record. A recorded sign-out prevents reimport.

Vibe stores its OIDC tokens in files and locks refreshes within each HOME.
All agents of an owner hold the same tokens, so the runner renews them itself,
once per owner, 3 minutes before they expire, and hands them to every open Vibe
session. It runs Vibe's own refresh code under the agent's UID. If that fails,
the CLIs renew the tokens as usual.
When several agents start on one runner with the same expired OIDC session,
the first gets up to 12 seconds to renew it. The others then reload the
owner's credentials from the API before launching. This also applies to
tokens expiring within Vibe's 30-second refresh window.

If two agents refresh the same session,
Vibe can discard the rejected tokens in one HOME while leaving its OIDC
selection in place. The runner ignores that incomplete state so the other
agent can save the renewed tokens. Signing out clears the selection too.
If the saved tokens were already lost or revoked, sign in again once from
a Vibe terminal.

Vibe's OIDC refresh token works once, and Vibe also refreshes it while exiting
(to report the end of the session). So closing a terminal waits for the CLI to
exit before the last save, a rotated login is passed on to the owner's other open
Vibe terminals, terminals close one by one on shutdown, and `vibe-service` is
deployed `stop-first`. Shutdown has a 50 s budget
(`TERMINAL_SHUTDOWN_BUDGET_SEC`), below the 60 s `stop_grace_period` of the
runner services: slow terminals end up closing together, and every login gets a
last save. Vibe's shared app server is off:
it outlives its terminal.

## Endpoints

All backends expose the same HTTP surface; capabilities the active
backend doesn't support return `501`.

- `GET  /health` — includes `capabilities` (e.g. `fs/v1`)
- `POST /execute` — sync agent run
- `POST /stream` — SSE stream
- `POST /v1/chat/completions` — OpenAI-compatible
- `POST /v1/completions`
- `GET  /v1/models`
- `POST /code/execute` — direct python/shell exec (no LLM)
- `POST /exec-shell` — shell exec in agent's project workspace (`timeout` ≤ 1800 s;
  a relative `cwd` is resolved inside the project; on timeout the whole process group is killed)
- `POST /exec-bg/start` — start a background command (same UID/env isolation as
  `/exec-shell`), returns `command_id`. `GET /exec-bg/{id}/output?since=` reads
  output incrementally with `state`/`exit_code`/`next_offset`; `POST /exec-bg/{id}/kill`
  kills its process group; `POST /exec-bg/kill-all` kills all of the agent's
  (end of task). Limits: `BG_COMMANDS_MAX_PER_AGENT` (5), `BG_COMMANDS_MAX_LIFETIME_S`
  (3600), finished records kept `BG_COMMANDS_RETENTION_S` (900). See `src/background_commands.py`.
- `POST /projects/ensure` — clone/refresh per-agent project
- `POST /fs/read|write|edit|list|glob|grep` — native file API (`routes_fs.py`,
  `fs_ops.py`). Runs as the agent UID, confined to the agent's project
  directory (realpath + prefix check, symlinks included). Errors are typed:
  `{"ok": false, "error": {"code", "message"}}` with `NOT_FOUND`,
  `IS_DIRECTORY`, `NOT_A_DIRECTORY`, `TOO_LARGE`, `BINARY`, `NO_MATCH`,
  `AMBIGUOUS_MATCH`, `PATH_FORBIDDEN`, `INVALID_ARGUMENT`,
  `PERMISSION_DENIED`, `NO_WORKSPACE`, `IO_ERROR`. `/fs/edit` writes a temp
  file and renames it over the target. The API uses these when `/health`
  lists `fs/v1` and falls back to `/exec-shell` otherwise.
- Runners advertising `fs/read-lines/v1` also accept 1-based inclusive
  `start_line` and `end_line` on UTF-8 `POST /fs/read`. An omitted end reads
  through EOF. The response includes `total_lines`, `utf16_length` and `size`
  for the whole file, with just the selected text in `content`. The runner
  scans the file in chunks to compute totals. With neither bound, the original
  whole-file response is unchanged.
- The same capability enables `POST /fs/read-many`. Send `reads` with 1–6
  objects carrying `path` and optional line bounds. One helper runs all
  reads under the same agent UID in the same project. Each entry in `results`
  contains the corresponding read response or typed error in request order.
  Files over 64 KiB return `TOO_LARGE` for individual retry via `/fs/read`.
  Run `python scripts/benchmark_fs_reads.py` from `runner-service/` to compare
  response bytes, elapsed time and CPU with six parallel requests.

Auth (claude-code only):

- `GET/POST /auth/status` · `/auth/login` · `/auth/token`
- `GET/POST /auth/agent/{id}/...`
- `GET/POST /auth/owner/{id}/...`

## Layout

```
runner-service/
├── Dockerfile
├── requirements.txt
└── src/
    ├── server.py             entry point
    ├── config.py             RUNNER_TYPE + shared constants
    ├── models.py             Pydantic schemas
    ├── security.py           API key
    ├── agent_user.py         per-agent isolated home
    ├── code_executor.py      python/shell exec
    ├── routes_api.py         agent + shell endpoints
    ├── routes_auth.py        auth endpoints
    ├── routes_fs.py          /fs/* native file API (runs fs_ops.py as agent UID)
    ├── fs_ops.py             file-op helper: confinement + typed errors
    ├── entrypoint.sh
    └── backends/
        ├── __init__.py       factory: RUNNER_TYPE → backend instance
        ├── base.py           RunnerBackend abstract base
        ├── cli_backend.py    common CLI runner base
        ├── claude_code.py    Claude Code backend (with OAuth)
        ├── claude_interactive.py  PTY-driven TUI mode (no `-p`)
        ├── claude_oauth.py
        ├── claude_token_store.py
        ├── openclaw.py
        ├── hermes.py
        ├── opencode.py
        ├── vibe.py           Mistral Vibe Code
        ├── sandbox.py
        └── mock.py             canned-response LLM (testing)
```

## Claude Code: interactive mode

Anthropic announced that Claude Code's headless mode (`claude -p` /
`--print`) is moving to API-rate pricing while the interactive TUI keeps
subscription pricing. The runner runs in **interactive mode**: the CLI is
spawned without `-p`, driven through a PTY, and the assistant's reply is
captured by waiting for an idle window.

The one-shot Claude driver uses the interactive fallback below and retains
its own defaults (`y` / first option) when no model is configured.
Its timing controls are `CLAUDE_INTERACTIVE_IDLE_SECS` and
`CLAUDE_INTERACTIVE_TIMEOUT`.

## Interactive startup fallback for all CLI runners

The shared terminal handles known startup dialogs with built-in rules first.
For other yes/no confirmations, numbered choices, arrow menus and Enter
prompts, it can send the dialog text to an OpenAI-compatible model. A screen
that asks for or shows a credential (password, API key, one-time code…) is
never sent or answered: it is left to the user. Without
a valid decision, the terminal leaves the dialog for manual input. This
assistance ends when the CLI is ready, someone types, a workflow submits
input, or 45 seconds elapse. Reattaching to a running CLI never enables it.

**Recommended:** select the LLM from the **team-api Admin Settings**
("CLI runners — Interactive fallback LLM" card). The runner fetches
the resolved endpoint/api-key/model from
`GET /api/internal/runner-llm/claude-fallback` (authenticated with the
shared `CODER_API_KEY`) and caches it for 60s. This avoids touching
env vars on every deployment and keeps the API key encrypted at rest in
the `llm_configs` table.

For local dev or operator overrides, the following env vars still work
and take priority over the admin setting:

- `CLAUDE_FALLBACK_LLM_URL` — base URL of an OpenAI-compatible endpoint
- `CLAUDE_FALLBACK_LLM_KEY` — bearer token (also readable from
  `/run/secrets/CLAUDE_FALLBACK_LLM_KEY`)
- `CLAUDE_FALLBACK_LLM_MODEL` — model name (default `gpt-4o-mini`)

## Mock backend

Set `RUNNER_TYPE=mock` to run without any real CLI or API key. The backend
returns deterministic canned responses chosen by simple keyword matching
against the prompt, with realistic-looking token counts, costs, and
durations. Streaming splits each response into word-sized SSE chunks.

Useful env vars:

- `MOCK_DELAY_MS` — per-chunk delay when streaming (default: `50`)
- `MOCK_FAIL_ON` — substring that triggers a simulated error response
- `MOCK_TIMEOUT_ON` — substring that triggers a simulated timeout

`docker-compose up mock-service` exposes it on `localhost:8010`. Quick test:

```sh
curl -s -X POST http://localhost:8010/execute \
  -H "X-API-Key: $CODER_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"content":"hello"}'
```

## Gemini CLI

Select **Gemini CLI Agent** when creating an agent (`runner=gemini`). The
`gemini-service` service uses the shared runner image with `RUNNER_TYPE=gemini`.
Choose a Google LLM configuration to inject its API key and model; alternatively
set `GEMINI_API_KEY` on the service. Without either, configure authentication in
the native terminal. There is no Pulsar-managed Google OAuth callback flow.

The model defaults to the CLI's own choice unless a per-agent model is selected.
Native `~/.gemini/settings.json`, `.env`, `oauth_creds.json` and
`google_accounts.json` are persisted through the existing encrypted config
store. Managed MCP entries are refreshed at spawn and stripped before saving the
user settings. Base instructions are written to `~/.gemini/GEMINI.md`; project
`GEMINI.md` and `AGENTS.md` are also loaded.

The runner supports the shared interactive terminal and headless JSON/streaming
execution. The agent's skip-permissions toggle selects `yolo` or `default`
approval mode. Headless results report token usage; terminal usage accounting
is not implemented for Gemini yet. In-app updates are disabled; rebuilding the
image installs npm's latest stable `@google/gemini-cli`.

Upstream contracts: [configuration](https://geminicli.com/docs/reference/configuration/),
[authentication](https://geminicli.com/docs/get-started/authentication/),
[headless output](https://geminicli.com/docs/cli/headless/).
