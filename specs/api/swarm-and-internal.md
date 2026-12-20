# Swarm API & internal routes

Sources: `internalClaudeTokens.ts`, plus the inline MCP handlers in `api/src/index.ts`.

---

## 1. External Swarm API — removed

The external `/api/swarm/*` REST routes and the `/api/swarm/mcp` transport were opened only by the ownerless instance-wide ("legacy") API key. That key has been removed for good (migration `202610160001_remove_legacy_api_keys`), and the surface with it. External integrations use a personal scoped key instead — see [mcp-surfaces.md](mcp-surfaces.md).

---

## 2. Internal routes — `/api/internal/*`

These are server-to-server routes used by the runner service. They are protected by the shared `CODER_API_KEY` Bearer secret, **not** a user JWT.

### GET `/api/internal/claude-tokens/:ownerId`
Return the Claude OAuth token for a given user (so the runner can call Anthropic on the user's behalf).

### POST `/api/internal/claude-tokens/:ownerId`
Store a refreshed token.
- **Body**: `{ accessToken, refreshToken, expiresIn? | expiresAt? }`.

### DELETE `/api/internal/claude-tokens/:ownerId`
Revoke the stored token.

---

### Deploy pause — `/api/internal/deploy-pause`

Called by the PulsarCD deploy hooks (`devops/docker-compose.pre.sh` → `devops/deploy-pause.sh pause`, `devops/docker-compose.post.sh` → `deploy-pause.sh resume`) over the stack's `backend` overlay. Protected by its **own** Bearer token, not `CODER_API_KEY` (which runners hold): `DEPLOY_CONTROL_TOKEN` when set, otherwise `HMAC-SHA256(JWT_SECRET, "pulsarteam-deploy-control")` in hex. `401` without a token, `403` on a wrong one, `503` when neither secret is configured. Source: `routes/internalDeployPause.ts`, `services/deployPause.ts`.

The pause is per environment (setting `deploy_pause:<env>`, shared by every replica on the database). `environment` (body or query) is optional; a replica whose environment is locked answers `409` to any other value.

- **GET** — `{ environment, paused, expired, state, running }`. `running` lists the paused tasks whose run has not wound down yet in this process.
- **POST `/pause`** — body `{ environment?, ttlSeconds? (clamped 60 s–6 h, default 30 min), reason? }`. Writes the pause first, then gives every running task of the environment a regular Stop recorded in history as `by: "deploy-pause"`. Calling it again extends the deadline and keeps the tasks already stopped. Returns the GET payload plus `stopped`.
- **POST `/resume`** — body `{ environment? }`. Clears the pause, then resumes (as `PATCH /tasks/:id/clear-stopped` does) only the tasks the pause stopped whose latest Stop is still the pause's; deleted tasks and tasks stopped by someone since are left alone. Returns `{ environment, wasPaused, resumed, skipped }`.

While a pause is active the task loop does no workflow recheck and no resume, recurring rules don't spawn, and `run_agent` actions skip with reason `deploy-paused` (the chain stays armed). An expired pause, whose post hook never ran, is resumed by the task loop on its own. The hook never fails a deploy: it warns and continues. Set `DEPLOY_PAUSE_TASKS=false` in the deployment environment to turn it off.

---

## 3. Internal MCP endpoints (JWT-protected)

Mounted directly in `api/src/index.ts`. Each `ALL /api/<name>/mcp` exposes a JSON-RPC handler for an MCP server that the API runs in-process.

| Path | Purpose |
|---|---|
| `/api/code-index/mcp` | Local code-index symbol/semantic search. |
| `/api/gandi-dns/mcp` | Gandi DNS management. |
| `/api/auto-learn/mcp` | Auto-learning utility (records facts agents discover). |
| `/api/browser/mcp` | Headless browser tools. |
| `/api/swarm-api/mcp` | The Swarm API MCP, internal-bound — used by agents to delegate to other agents. |
| `/api/pulsar-gateway/mcp` | The Pulsar Gateway MCP — the **single** MCP injected into CLI runner agents. Exposes task control via one unified `update_task` tool (move the auto-detected current task between columns and/or mark it finished with a summary + commits) plus `list_mcps` / `call_mcp_tool`, through which the agent dynamically discovers and invokes every other MCP available to it or its board (agent plugins ∪ board plugins ∪ direct agent MCPs ∪ Swarm API). `list_mcps()` lists tool names grouped by server. Pass `{ signatures: true }` for the previous compact signatures and short descriptions. Pass `{ server }` for full descriptions and input schemas on one server or `{ server, tool }` for a single schema. The server name or id is case-insensitive. Tool names require an exact match. `update_task` echoes only the fields it can change (id, title, status, board, repo, storage, commit count), not the whole task. Results are compact JSON. Replaces the old per-plugin static MCP wiring at spawn. |
| `/api/gmail/mcp`, `/api/outlook/mcp` | Email; runs in-process and can read agent-side attachment files via the runner bridge. |
| `/api/gdrive/mcp`, `/api/onedrive/mcp` | Cloud storage. |
| `/api/github/mcp`, `/api/slack/mcp`, `/api/jira/mcp`, `/api/wordpress/mcp`, `/api/s3/mcp` | Per-integration MCPs. |
