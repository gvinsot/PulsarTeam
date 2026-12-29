"""
OpenAI Codex backend — wraps the `@openai/codex` CLI in headless mode.

Mirrors the claude-code (paid) pattern so operators can lean on their
ChatGPT plan (OAuth) the same way they lean on a Claude Pro/Max plan:
  - OAuth PKCE flow against auth.openai.com (see codex_oauth.py)
  - Per-owner token persistence via team-api (encrypted at rest)
  - Per-agent HOME isolation gives each agent its own auth.json copy
  - Automatic refresh_token grant before each spawn (matching the claude
    paid pattern)
  - Falls back to OPENAI_API_KEY when no OAuth token is present

CLI surface (from `codex exec --help`):
  codex exec [prompt]
    --json                                       # JSONL events on stdout
    --model, -m <id>                             # e.g. gpt-5-codex
    --cd <dir>                                   # working directory
    --full-auto                                  # auto-approve safe ops
    --dangerously-bypass-approvals-and-sandbox   # skip every prompt
    --skip-git-repo-check                        # allow non-git workspaces
    --output-last-message <path>                 # write final reply to file
    --output-schema <file>                       # constrain final reply
    resume [session-id] [prompt]                 # continue a recorded session

The prompt may be passed as a positional argument OR via stdin (so we
keep `pass_prompt_via_stdin = False` and embed it in the args).

JSON event shape emitted by `codex exec --json`:
  {"id":"...","msg":{"type":"task_started"}}
  {"id":"...","msg":{"type":"agent_message_delta","delta":"..."}}
  {"id":"...","msg":{"type":"agent_message","message":"..."}}
  {"id":"...","msg":{"type":"exec_command_begin", ...}}
  {"id":"...","msg":{"type":"token_count","info":{"total_token_usage":{...},
                     "last_token_usage":{...}},"rate_limits":{...}}}
      (legacy builds emitted the counts flat: {"type":"token_count",
       "input_tokens":...,"output_tokens":...} — both are accepted, see
       _accumulate_token_count)
  {"id":"...","msg":{"type":"task_complete","last_agent_message":"..."}}
"""

import os
import json
from typing import Optional, AsyncIterator

from command_security import sanitize_env
from config import logger
from .cli_backend import CliBackend, resolve_model_spec
from .codex_token_store import (
    hydrate_agent_auth,
    push_agent_auth_if_changed,
    read_local_auth,
    auth_file_path,
    load_owner_blob,
    save_owner_blob,
    save_owner_blob_if_newer,
    write_local_auth,
    auth_method_for_blob,
    global_auth_method,
)
from .codex_oauth import (
    initiate_owner_login,
    initiate_agent_login,
    get_owner_oauth_flow,
    pop_owner_oauth_flow,
    get_agent_oauth_flow,
    pop_agent_oauth_flow,
    exchange_owner_code,
    exchange_agent_code,
    refresh_blob,
    is_blob_expired,
    blob_account_email,
    blob_plan_type,
    parse_blob_input,
    try_exchange_code_from_prompt,
)
from agent_user import ensure_agent_user
from .claude_token_store import get_subprocess_kwargs, run_blocking
from .runner_mcp_config import (
    configure_codex_mcp,
    configure_codex_permissions,
    strip_codex_managed_block,
)
from .runner_instructions_config import configure_codex_instructions
from .runner_azure_config import apply_azure_env


# Codex CLI honors $CODEX_HOME for its auth/state location. When set, the
# tokens live in $CODEX_HOME/auth.json instead of ~/.codex/auth.json. We do
# NOT set it ourselves — per-agent HOME isolation (handled by
# ensure_agent_user) already gives every agent its own ~/.codex tree.


def _resolve_codex_model(llm_config: Optional[dict]) -> str:
    """Return the `--model` value codex should run with.

    We deliberately do NOT fall back to RUNNER_MODEL / a hardcoded default:
    pinning a model (e.g. gpt-5-codex) fights codex's own evolving default and
    can downgrade the operator's ChatGPT-plan model. Return the per-agent model
    only when one is explicitly configured; an empty string means "pass no
    --model flag" so codex uses its built-in default — mirrors the opencode
    backend's _resolve_opencode_model.
    """
    return resolve_model_spec(llm_config)


# ── token_count accounting ──────────────────────────────────────────────────

_TOKEN_KEYS = ("input_tokens", "output_tokens", "total_tokens")
_ZERO_TOKENS = {k: 0 for k in _TOKEN_KEYS}


def _int(value) -> int:
    try:
        return max(0, int(value or 0))
    except (TypeError, ValueError):
        return 0


def _usage_totals(block) -> Optional[dict]:
    """Flatten one codex `TokenUsage` block into our canonical token triple.

    `input_tokens` already includes `cached_input_tokens` and `output_tokens`
    already includes `reasoning_output_tokens` — both extra fields are
    breakdowns of the totals, so adding them would double-count.
    """
    if not isinstance(block, dict):
        return None
    inp = _int(block.get("input_tokens"))
    out = _int(block.get("output_tokens"))
    if not inp and not out:
        return None
    return {
        "input_tokens": inp,
        "output_tokens": out,
        "total_tokens": _int(block.get("total_tokens")) or (inp + out),
    }


def _accumulate_token_count(msg: dict, state: dict) -> None:
    """Fold one codex `token_count` event into the run's running total
    (stored under ``state["tokens"]``, read by the `task_complete` handler).

    Two wire shapes exist:
      • legacy (codex ≤ 0.2x):
          {"type": "token_count", "input_tokens": N, "output_tokens": M}
      • current:
          {"type": "token_count",
           "info": {"total_token_usage": {...}, "last_token_usage": {...},
                    "model_context_window": N},
           "rate_limits": {...}}

    The move to the nested shape broke the flat reader silently — every field
    it looked for was gone, so each codex turn was billed as 0 tokens and the
    budget screen under-reported every codex agent.

    `total_token_usage` is cumulative over the whole session, which after a
    `codex exec resume` already covers turns billed by earlier runs. This run's
    share is therefore (total − baseline), the baseline being taken from the
    FIRST event seen: `first.total − first.last`. Deriving from the cumulative
    counter rather than summing `last_token_usage` also makes the fold
    idempotent — codex re-emits `token_count` on rate-limit refreshes with an
    unchanged `info`, and a naive sum would double-count those.
    """
    info = msg.get("info")
    if isinstance(info, dict):
        total = _usage_totals(info.get("total_token_usage"))
        if not total:
            # Rate-limit-only refresh (no usage attached) — nothing to fold.
            return
        last = _usage_totals(info.get("last_token_usage")) or _ZERO_TOKENS
        if "token_baseline" not in state:
            state["token_baseline"] = {
                k: max(0, total[k] - last.get(k, 0)) for k in _TOKEN_KEYS
            }
        baseline = state["token_baseline"]
        state["tokens"] = {k: max(0, total[k] - baseline.get(k, 0)) for k in _TOKEN_KEYS}
        return

    flat = _usage_totals(msg)
    if flat:
        # Legacy shape: the counts are already this run's cumulative totals,
        # so the last event seen wins.
        state["tokens"] = flat


class CodexBackend(CliBackend):
    name = "codex"
    cli_command = "codex"
    pass_prompt_via_stdin = False  # prompt goes in as a positional arg
    supports_oauth_login = True    # OAuth PKCE against auth.openai.com
    supports_token_set = True      # accepts a full auth.json blob via /auth/token
    supports_interactive_terminal = True  # `codex` (no `exec` subcommand) is a real TUI

    # `codex` records every turn's cumulative token usage in its rollout
    # transcripts (~/.codex/sessions/**/rollout-*.jsonl), so terminal-driven
    # turns can be billed by tailing those. See usage_watcher.
    usage_watch_kind = "codex"

    # config.toml is where codex saves the model the user picks with `/model`,
    # plus their project trust decisions. auth.json is NOT listed — it has its
    # own owner-scoped store and creds watcher.
    persisted_config_files = (".codex/config.toml",)


    def _sanitize_persisted_config(self, name: str, raw: str) -> Optional[str]:
        """Persist config.toml without our managed blocks: they are rewritten at
        every spawn, and the MCP one embeds a short-lived gateway token, so
        saving them would only archive stale state."""
        if name != "config.toml":
            return raw
        stripped = strip_codex_managed_block(raw).strip()
        return stripped + "\n" if stripped else None

    def _full_access(self, permissions: Optional[dict]) -> bool:
        """The agent's `dangerousSkipPermissions` toggle — ON by default."""
        exec_perms = (permissions or {}).get("execution", {})
        return bool(exec_perms.get("dangerousSkipPermissions", True))

    def _configure_mcp(self, agent_user, agent_id) -> None:
        # Writes [mcp_servers.*] tables into ~/.codex/config.toml. NOTE: HTTP
        # MCP support in codex is version-dependent — see configure_codex_mcp.
        configure_codex_mcp(agent_user, agent_id)
        # Pins the permission profile the bypass flag starts with, so the TUI
        # doesn't fall back to `:workspace` mid-session — see
        # configure_codex_permissions.
        configure_codex_permissions(
            agent_user, agent_id,
            full_access=self._full_access(self._get_permissions(agent_id) if agent_id else None),
        )

    def _configure_instructions(self, agent_user, agent_id) -> None:
        # Writes the agent's base instructions into ~/.codex/AGENTS.md.
        configure_codex_instructions(agent_user, agent_id)

    # ── Interactive terminal recipe ───────────────────────────────────────

    async def prepare_interactive(self, agent_id, owner_id=None) -> dict:
        """Build a recipe to spawn `codex` (no `exec` subcommand) in a
        shared PTY. Same per-agent isolation and auth hydration as the
        headless `run_sync`/`stream_events` path.

        Deliberately NOT the CliBackend prepare_interactive template: codex
        spawns with a plain sanitized env (no _agent_env LLM/GitHub-token
        injection, which could change codex's auth selection) and has its
        own auth hydration + creds watcher."""
        # Hydrate the per-agent ~/.codex/auth.json + refresh the OAuth
        # token if it's about to expire. Reuses the same code path the
        # headless modes call before every spawn.
        await self._hydrate_for_exec(agent_id, owner_id)

        agent_user = await ensure_agent_user(agent_id, owner_id=owner_id) if agent_id else None
        effective_user = self._resolve_effective_user(agent_id, agent_user)
        # Off-loop: these helpers do blocking team-api fetches. The restore runs
        # first so the MCP block below merges into the user's own config.toml
        # (their `/model` pick) rather than into a blank file.
        await run_blocking(self._restore_persisted_config, effective_user, agent_id)
        await run_blocking(self._configure_mcp, effective_user, agent_id)
        await run_blocking(self._configure_instructions, effective_user, agent_id)
        await run_blocking(self._configure_github, effective_user, agent_id)
        await run_blocking(self._configure_azure, effective_user, agent_id)

        # cwd: the agent's project workspace when available, else the
        # generic CLI cwd.
        cwd = self._resolve_cwd(agent_id)

        # The interactive CLI is just `codex` — no `exec`, no `--json`, no
        # positional prompt. The user types into the TUI. Pass `--model` ONLY
        # when the agent has an explicit model; otherwise let codex use its
        # own default (see _resolve_codex_model).
        cmd = [self.cli_command]
        if self._full_access(self._get_permissions(agent_id) if agent_id else None):
            cmd.append("--dangerously-bypass-approvals-and-sandbox")
        llm_config = self._get_llm_config(agent_id) or {}
        effort = llm_config.get("reasoningEffort")
        if effort:
            cmd += ["-c", f'model_reasoning_effort="{effort}"']
        model = _resolve_codex_model(llm_config)
        if model:
            cmd += ["--model", model]

        # Env: minimal sanitized env keyed on agent_user.
        # CODEX_HOME is implicit via the HOME of the
        # dropped UID (see ensure_agent_user).
        env = sanitize_env(os.environ, agent_user)
        # The Azure CLI plugin's AZURE_*/ARM_* vars don't touch codex's own
        # auth selection, so they are safe to add here (see runner_azure_config).
        apply_azure_env(env, (effective_user or {}).get("home"))

        kwargs = get_subprocess_kwargs(effective_user) or {}

        # Reverse-sync hook (same idea as claude-code): when the user runs
        # `codex login` inside the TUI, the CLI rewrites ~/.codex/auth.json.
        # The headless `run_sync` / `stream_events` already do this via
        # `_push_back_if_changed` around each exec, but the interactive
        # session lives for hours — without a poll the fresh blob only gets
        # pushed back at session close, and if the container restarts
        # before then the stale team-api record overwrites the file again.
        captured_owner = self._resolve_owner_id(owner_id, agent_user)
        captured_user = agent_user

        def _persist_blob(blob: dict) -> None:
            if not captured_owner:
                # No owner anywhere (a global, agent-less deployment): nothing
                # to key a team-api record on. /app/data is NOT persisted in
                # the swarm deployment (see devops/docker-compose.swarm.yml),
                # so this blob dies with the container — log it rather than
                # dropping it silently.
                logger.warning(
                    "[Codex Auth] Refreshed auth.json for an owner-less agent — "
                    "nowhere to persist it, it will be lost when the container moves"
                )
                return
            ok = save_owner_blob_if_newer(captured_owner, blob)
            if not ok:
                # Raising is the watcher's retry signal: the marker doesn't
                # advance, so the next tick tries this blob again.
                raise RuntimeError(f"save_owner_blob_if_newer failed for owner {captured_owner}")

        def _creds_dedup_key(blob: dict) -> Optional[str]:
            tokens = (blob or {}).get("tokens") or {}
            if isinstance(tokens, dict):
                return tokens.get("access_token")
            return None

        creds_watch_path = auth_file_path(captured_user) if captured_user else os.path.expanduser("~/.codex/auth.json")

        recipe = {
            "cmd": cmd,
            "cwd": cwd,
            "env": env,
            "preexec_fn": kwargs.get("preexec_fn"),
            "creds_watch_path": creds_watch_path,
            "creds_on_change": _persist_blob,
            "creds_dedup_key": _creds_dedup_key,
        }
        # This prepare_interactive doesn't go through the CliBackend template,
        # so the config-persistence and token-accounting watchers have to be
        # wired in explicitly.
        recipe.update(self._config_persistence_extras(agent_id, effective_user))
        recipe.update(self._usage_watch_extras(agent_id, effective_user))
        return recipe

    # ── Lifecycle ─────────────────────────────────────────────────────────

    async def startup(self) -> None:
        await super().startup()
        auth_json = os.path.expanduser("~/.codex/auth.json")
        if os.path.isfile(auth_json):
            try:
                with open(auth_json) as f:
                    blob = json.load(f)
                method = auth_method_for_blob(blob)
                if method == "oauth":
                    email = blob_account_email(blob) or "unknown"
                    plan = blob_plan_type(blob) or "unknown"
                    logger.info(f"  Auth: ChatGPT plan OAuth ({plan}, {email})")
                else:
                    logger.info("  Auth: ~/.codex/auth.json present (API key)")
            except (OSError, json.JSONDecodeError):
                logger.info("  Auth: ~/.codex/auth.json present but unreadable")
        elif os.getenv("OPENAI_API_KEY"):
            logger.info("  Auth: OPENAI_API_KEY (API credits)")
        else:
            logger.info(
                "  No auth configured for codex yet. Use POST /auth/login to start an OAuth "
                "flow, paste an auth.json via POST /auth/token, or set OPENAI_API_KEY. "
                "Falls back at exec time."
            )

    # ── Per-exec hydration + push-back ────────────────────────────────────

    async def run_sync(self, prompt, system_prompt=None, agent_id=None,
                       owner_id=None, task_id=None, session_id=None, messages=None):
        # Allow in-chat completion of a pending OAuth flow (mirrors the
        # claude-code paid backend): when the user just pasted a verification
        # code as their last message, exchange it before spawning the CLI.
        exchange_result = await try_exchange_code_from_prompt(prompt, agent_id=agent_id, owner_id=owner_id)
        if exchange_result is not None:
            if exchange_result.get("status") == "authenticated":
                return {
                    "status": "success",
                    "output": f"Codex authentication successful ({exchange_result.get('email','')}). You can now send your request.",
                }
            return {
                "status": "auth_required",
                "output": "",
                "error": exchange_result.get("message", "Token exchange failed."),
            }

        baseline_mtime = await self._hydrate_for_exec(agent_id, owner_id)
        try:
            return await super().run_sync(
                prompt, system_prompt=system_prompt, agent_id=agent_id,
                owner_id=owner_id, task_id=task_id, session_id=session_id,
                messages=messages,
            )
        finally:
            await self._push_back_if_changed(agent_id, owner_id, baseline_mtime)

    async def stream_events(self, prompt, system_prompt=None, agent_id=None,
                            owner_id=None, task_id=None, session_id=None,
                            messages=None) -> AsyncIterator[dict]:
        exchange_result = await try_exchange_code_from_prompt(prompt, agent_id=agent_id, owner_id=owner_id)
        if exchange_result is not None:
            if exchange_result.get("status") == "authenticated":
                yield {
                    "type": "result",
                    "content": f"Codex authentication successful ({exchange_result.get('email','')}). You can now send your request.",
                }
                return
            yield {
                "type": "error",
                "content": exchange_result.get("message", "Token exchange failed."),
            }
            return

        baseline_mtime = await self._hydrate_for_exec(agent_id, owner_id)
        try:
            async for event in super().stream_events(
                prompt, system_prompt=system_prompt, agent_id=agent_id,
                owner_id=owner_id, task_id=task_id, session_id=session_id,
                messages=messages,
            ):
                yield event
        finally:
            await self._push_back_if_changed(agent_id, owner_id, baseline_mtime)

    async def _hydrate_for_exec(self, agent_id: Optional[str], owner_id: Optional[str]) -> Optional[float]:
        agent_user = await ensure_agent_user(agent_id, owner_id=owner_id) if agent_id else None
        owner_id = self._resolve_owner_id(owner_id, agent_user)
        # Pull the owner-shared blob from team-api into the agent's local
        # ~/.codex/auth.json (per-agent HOME). Same pattern as claude-code's
        # owner-token hydration.
        if owner_id:
            await hydrate_agent_auth(agent_user, owner_id)
        # Proactively refresh the access_token if it's about to expire so the
        # codex CLI doesn't burn the request seeing an expired JWT. Mirrors
        # the claude-code paid backend's refresh_owner_token() path.
        blob, _ = read_local_auth(agent_user)
        if isinstance(blob, dict) and auth_method_for_blob(blob) == "oauth" and is_blob_expired(blob):
            new_blob = await refresh_blob(blob)
            if new_blob:
                try:
                    write_local_auth(agent_user, new_blob)
                except OSError as e:
                    logger.warning(f"[Codex Auth] refresh ok but write_local_auth failed: {e}")
                if owner_id:
                    await run_blocking(save_owner_blob_if_newer, owner_id, new_blob)
                logger.info("[Codex Auth] Refreshed access_token via refresh_token grant")
            else:
                logger.warning("[Codex Auth] Token expired and refresh failed — codex may prompt for re-login")
        _, mtime = read_local_auth(agent_user)
        return mtime

    @staticmethod
    def _resolve_owner_id(owner_id: Optional[str], agent_user: Optional[dict]) -> Optional[str]:
        """The owner the auth blob belongs to, falling back to the one recorded
        on the agent's unix user.

        Not every caller carries the header: a terminal attach without
        `owner_id`, or a task injected by the workflow engine, would otherwise
        run with owner_id=None — which silently disables BOTH hydration and
        the push-back of a rotated refresh_token. `ensure_agent_user` already
        resolved the owner from team-api, so use it."""
        if owner_id:
            return owner_id
        return (agent_user or {}).get("owner_id") or None

    async def _push_back_if_changed(self, agent_id: Optional[str],
                                    owner_id: Optional[str],
                                    baseline_mtime: Optional[float]) -> None:
        try:
            agent_user = await ensure_agent_user(agent_id, owner_id=owner_id) if agent_id else None
            owner_id = self._resolve_owner_id(owner_id, agent_user)
            if not owner_id:
                return
            await push_agent_auth_if_changed(agent_user, owner_id, baseline_mtime)
        except Exception as e:
            logger.warning(f"[Codex Auth] push-back failed for owner {owner_id}: {e}", exc_info=True)

    async def after_terminal_login(self, agent_id: Optional[str], owner_id: Optional[str]) -> None:
        """The user just completed the TUI's browser sign-in (callback relayed
        by oauth_callback_relay): store the auth.json the CLI wrote as the
        owner's credentials.

        Unconditional on purpose. The creds watcher only ever moves the store
        forward (save_owner_blob_if_newer), but a re-login after a revoked
        refresh token is exactly the case where the stored — dead — copy can
        look fresher. A deliberate login is an explicit user action, like the
        OAuth exchange routes, so it may replace it."""
        agent_user = await ensure_agent_user(agent_id, owner_id=owner_id) if agent_id else None
        owner_id = self._resolve_owner_id(owner_id, agent_user)
        if not owner_id:
            return
        blob, _ = read_local_auth(agent_user)
        if not isinstance(blob, dict) or auth_method_for_blob(blob) != "oauth":
            logger.warning(
                f"[Codex Auth] Terminal sign-in relayed for agent {agent_id} but no OAuth "
                "auth.json was found — leaving the stored credentials untouched"
            )
            return
        if await run_blocking(save_owner_blob, owner_id, blob):
            logger.info(f"[Codex Auth] Stored the terminal sign-in of {blob_account_email(blob) or 'unknown account'} for owner {owner_id}")

    # ── Command builder ───────────────────────────────────────────────────

    def _build_command(self, prompt, stream, system_prompt, agent_id, task_id, permissions):
        cmd = [self.cli_command, "exec"]

        if stream:
            cmd.append("--json")

        # Pass --model ONLY when the agent explicitly selected one; otherwise
        # let codex use its own (evolving) default rather than pinning a stale
        # model. See _resolve_codex_model.
        llm_config = self._get_llm_config(agent_id) or {}
        effort = llm_config.get("reasoningEffort")
        if effort:
            cmd += ["-c", f'model_reasoning_effort="{effort}"']
        model = _resolve_codex_model(llm_config)
        if model:
            cmd += ["--model", model]
        # Codex refuses to run outside a git repo unless told otherwise; the
        # per-agent workspace isn't always a repo (e.g. fresh sandbox dir).
        cmd.append("--skip-git-repo-check")

        # Permissions: same toggle name as the other backends. ON by default
        # for headless ops; OFF flips us to `--full-auto` which still
        # auto-runs safe operations but prompts for destructive ones (codex
        # in headless mode will then fail-fast, which is the expected
        # fallback when an agent isn't allowed to skip prompts).
        if self._full_access(permissions):
            cmd.append("--dangerously-bypass-approvals-and-sandbox")
        else:
            cmd.append("--full-auto")

        # Session resume: codex prints a session_id at the start of every run
        # (event `session_configured`). Capturing/persisting it would require
        # overriding stream_events; for now we always run a fresh session,
        # matching the opencode/hermes baseline. The user prompt is enough
        # for headless one-shot tasks.

        # Append the system prompt (codex has no dedicated flag for this in
        # headless mode — prepend it to the user prompt instead, separated
        # by a blank line so the model still treats it as instructions).
        if system_prompt:
            prompt = f"{system_prompt}\n\n{prompt}"

        # Positional prompt MUST come last.
        cmd.append(prompt)
        return cmd

    # ── Output parsing ────────────────────────────────────────────────────

    def _parse_sync_result(self, stdout: str) -> dict:
        """`codex exec` without --json prints the final assistant reply as
        plain text (no JSON envelope). Return it directly."""
        return {"status": "success", "output": stdout.strip()}

    def _parse_stream_event(self, line: str, state: Optional[dict] = None) -> Optional[dict]:
        """Translate codex's JSONL event stream into the canonical event
        shape consumed by stream_events in cli_backend.

        Codex emits events of the form:
          {"id": "...", "msg": {"type": "...", ...}}

        `state` is the per-run scratch dict from cli_backend.stream_events;
        it carries the running token total until `task_complete`.
        """
        if state is None:
            state = {}
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            return {"type": "text", "content": line}

        msg = event.get("msg") if isinstance(event, dict) else None
        if not isinstance(msg, dict):
            return None

        mtype = msg.get("type", "")

        if mtype == "session_configured":
            # First event of every run — informational. We don't persist
            # the session_id yet (see _build_command for the rationale).
            return None

        if mtype == "agent_message_delta":
            return {"type": "text", "content": msg.get("delta", "")}

        if mtype == "agent_message":
            # Already streamed via deltas — skip to avoid duplicate text.
            return None

        if mtype == "agent_reasoning_delta":
            return {"type": "thinking", "content": msg.get("delta", "")}

        if mtype in ("exec_command_begin", "patch_apply_begin", "mcp_tool_call_begin"):
            tool = (
                msg.get("command")
                or msg.get("tool_name")
                or msg.get("server")
                or mtype.replace("_begin", "")
            )
            if isinstance(tool, list):
                tool = " ".join(str(x) for x in tool[:3])
            return {"type": "status", "content": f"Using tool: {tool}"}

        if mtype == "token_count":
            _accumulate_token_count(msg, state)
            return None

        if mtype == "task_complete":
            tokens = state.get("tokens") or {}
            final = msg.get("last_agent_message", "") or ""
            return {
                "type": "result",
                "content": final,
                "cost_usd": 0,
                "duration_ms": 0,
                "total_tokens": tokens.get("total_tokens", 0),
                "input_tokens": tokens.get("input_tokens", 0),
                "output_tokens": tokens.get("output_tokens", 0),
            }

        if mtype == "error":
            return {"type": "error", "content": msg.get("message", str(msg))}

        return None

    # ── Auth: global ──────────────────────────────────────────────────────

    async def auth_status(self) -> dict:
        method = global_auth_method()
        blob, _ = read_local_auth(None)
        if method == "oauth" and isinstance(blob, dict):
            return {
                "authenticated": True,
                "method": "oauth",
                "expired": is_blob_expired(blob),
                "email": blob_account_email(blob),
                "subscription": blob_plan_type(blob),
            }
        return {"authenticated": method != "none", "method": method}

    async def auth_login_url(self) -> Optional[str]:
        # Reuse the owner-flow store keyed by a sentinel id so a global flow
        # is still resumable across HTTP calls.
        return initiate_owner_login("__global__")

    async def auth_set_token(self, token: str) -> None:
        """Accepts either a full auth.json JSON blob or a raw access_token.
        Writes to ~/.codex/auth.json (used as the server-wide default)."""
        blob = parse_blob_input(token)
        write_local_auth(None, blob)
        logger.info("[Codex Auth] Saved global auth.json from /auth/token request")

    # ── Auth: per-owner ───────────────────────────────────────────────────

    async def owner_auth_status(self, owner_id: str) -> dict:
        blob = load_owner_blob(owner_id)
        if not isinstance(blob, dict):
            return {"authenticated": False, "owner_id": owner_id}
        method = auth_method_for_blob(blob)
        if method == "none":
            return {"authenticated": False, "owner_id": owner_id}
        return {
            "authenticated": True,
            "method": method,
            "expired": is_blob_expired(blob) if method == "oauth" else False,
            "owner_id": owner_id,
            "email": blob_account_email(blob),
            "subscription": blob_plan_type(blob),
        }

    async def owner_auth_login_url(self, owner_id: str) -> Optional[str]:
        blob = load_owner_blob(owner_id)
        if isinstance(blob, dict) and auth_method_for_blob(blob) == "oauth" and not is_blob_expired(blob):
            return None
        flow = get_owner_oauth_flow(owner_id)
        if flow:
            return flow["auth_url"]
        return initiate_owner_login(owner_id)

    async def owner_auth_callback(self, owner_id: str, code: str) -> dict:
        return await exchange_owner_code(owner_id, code)

    async def owner_set_token(self, owner_id: str, token: str) -> None:
        blob = parse_blob_input(token)
        if not save_owner_blob(owner_id, blob):
            raise RuntimeError("Failed to persist owner auth blob (team-api unreachable)")

    # ── Auth: per-agent ───────────────────────────────────────────────────

    async def agent_auth_status(self, agent_id: str) -> dict:
        agent_user = await ensure_agent_user(agent_id)
        if not agent_user:
            return {"authenticated": False, "agent_id": agent_id, "error": "Failed to resolve agent user"}
        # If the agent has an owner, the owner blob is authoritative.
        owner_id = agent_user.get("owner_id")
        if owner_id:
            blob = load_owner_blob(owner_id)
        else:
            blob, _ = read_local_auth(agent_user)
        if not isinstance(blob, dict):
            return {"authenticated": False, "agent_id": agent_id}
        method = auth_method_for_blob(blob)
        if method == "none":
            return {"authenticated": False, "agent_id": agent_id}
        return {
            "authenticated": True,
            "method": method,
            "expired": is_blob_expired(blob) if method == "oauth" else False,
            "agent_id": agent_id,
            "email": blob_account_email(blob),
            "subscription": blob_plan_type(blob),
        }

    async def agent_auth_login_url(self, agent_id: str) -> Optional[str]:
        agent_user = await ensure_agent_user(agent_id)
        if not agent_user:
            return None
        owner_id = agent_user.get("owner_id")
        if owner_id:
            blob = load_owner_blob(owner_id)
        else:
            blob, _ = read_local_auth(agent_user)
        if isinstance(blob, dict) and auth_method_for_blob(blob) == "oauth" and not is_blob_expired(blob):
            return None
        flow = get_agent_oauth_flow(agent_id)
        if flow:
            return flow["auth_url"]
        return initiate_agent_login(agent_id)

    async def agent_auth_callback(self, agent_id: str, code: str) -> dict:
        agent_user = await ensure_agent_user(agent_id)
        owner_id = agent_user.get("owner_id") if agent_user else None
        return await exchange_agent_code(agent_id, code, owner_id=owner_id)

    async def agent_set_token(self, agent_id: str, token: str) -> None:
        agent_user = await ensure_agent_user(agent_id)
        if not agent_user:
            raise RuntimeError("Failed to resolve agent user")
        blob = parse_blob_input(token)
        owner_id = agent_user.get("owner_id")
        if owner_id:
            if not save_owner_blob(owner_id, blob):
                raise RuntimeError("Failed to persist agent auth blob (team-api unreachable)")
        else:
            write_local_auth(agent_user, blob)
