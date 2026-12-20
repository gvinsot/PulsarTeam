# Plugins, Agent skills, MCP servers

## PulsarTeam built-in plugins

The former **Delegation & Management** plugin is replaced by:

| Plugin | MCP endpoint | Required key |
|---|---|---|
| PulsarTeam Admin | `/api/mcp/admin` | `admin` |
| PulsarTeam Management | `/api/mcp/management` | `management` or `admin` |
| PulsarTeam Insert | `/api/mcp/insert` | Board-bound `insert` |

Management keeps the `skill-delegation` identifier so existing agent and board
assignments survive. Built-in seeding updates its instructions and MCP binding.
Connect a key in the plugin's connector on the agent or board, then test the
connection. Keys are encrypted and scoped to that attachment; CLI agents use
them through the Pulsar Gateway. Insert's target board is determined by its key.

These plugins call the existing key-authenticated endpoints on loopback, with
no internal service JWT. Only the three canonical server IDs and their exact
URLs may use this transport; remote catalog servers retain the public-HTTPS
guard and redirects are refused. No Read surface is introduced.

## Remote MCP catalog and scoped connections — `/api/remote-mcp`

See [remote MCP guide](../../docs/remote-mcp.md). These routes require a session, except the OAuth callback and public client metadata document:

- `GET /catalog?search=&cursor=`: public HTTPS Streamable HTTP servers from the official registry, latest versions and paginated results.
- `POST /catalog/install`: `{ name, version, remoteIndex, mode: 'oauth' | 'api_key' }`; imports an explicitly selected registry version as a private plugin. No secrets in the definition.
- `GET /:id/status?agentId=...` or `?boardId=...`: connection status without credentials. Requires read access to exactly one scope.
- `POST /:id/auth-url`: `{ agentId? , boardId?, clientId?, clientSecret? }`, returns `{ authUrl }`; OAuth discovery/registration and an encrypted, expiring PKCE flow.
- `POST /:id/api-key`: `{ agentId?, boardId?, apiKey, headerName?, prefix?: '' | 'Bearer ' }`; encrypted scoped key storage.
- `POST /:id/test`: `{ agentId?, boardId? }`, returns `{ success, toolCount }` after connecting and discovering tools.
- `POST /:id/disconnect`: `{ agentId?, boardId? }`, removes the connection and pending OAuth flows.
- `GET /oauth/callback`: public; single-use state, PKCE and renewed scope authorization protect the token exchange.
- `GET /oauth/client-metadata`: public OAuth client metadata, no secrets.

All POST connection routes require edit access to exactly one scope. There is no implicit user-account fallback. Board inheritance at execution time uses the agent's persisted board.

Sources: `api/src/routes/plugins.ts`, `agentSkills.ts`, `mcpServers.ts`. All routes require JWT.

The product distinguishes three closely-related concepts:
- **Plugin** (a.k.a. "Skill") — a reusable bundle of instructions plus MCP server bindings. Attached to agents to extend their behavior.
- **Agent skill** — a snippet of system-level instructions injected globally for agents that opt in.
- **MCP server** — a JSON-RPC endpoint exposing tools to agents.

---

## 1. Plugins — `/api/plugins/*`

### GET `/api/plugins`
List all plugins (API keys masked).

### GET `/api/plugins/:id`
Single plugin.

### POST `/api/plugins`
- **Auth**: `admin`.
- **Body**: `{ name, description?, category?, icon?, instructions, pinned?, userConfigFields?: [...], mcpServerIds?: string[] }`.

The optional boolean `pinned` keeps an assigned plugin's instructions and MCP
signatures in the prompt in lazy mode. Only Basic Tools, Agents Direct Access
and plugins in the `security` category default to pinned: the first call to a
deferred plugin's tools returns its instructions instead of running, so consent
rules on MCP-backed plugins need no pin. Azure CLI has no MCP server; it loads
on demand and its catalogue line asks the agent to load it before any `az`
command. Pin custom rules that must apply without any MCP tool call.
The owner or an administrator can edit this flag. Explicit choices survive
built-in refreshes.

Basic Tools tells agents to load `skill-code-index` before exploring code when
it appears in Available Skills. It also gives the native tool and read-before-edit
rules once. Chat includes those rules in Project Context when Basic Tools is
absent or deferred.

### PUT `/api/plugins/:id`
- **Auth**: `admin`, except: a non-admin caller may update **only their per-agent user-config** for plugins they have attached.
- Preserves API keys that come back masked from the client.

### DELETE `/api/plugins/:id`
- **Auth**: `admin`.

### POST `/api/plugins/:id/mcps/:mcpId`
Bind an MCP server to the plugin. Admin only.

### DELETE `/api/plugins/:id/mcps/:mcpId`
Unbind. Admin only.

---

## 2. Agent skills — `/api/agent-skills/*`

### GET `/api/agent-skills`
List all skills.

### GET `/api/agent-skills/search`
- **Query**: `q` (required).

### GET `/api/agent-skills/:id`
Single skill.

### POST `/api/agent-skills`
- **Auth**: `advanced` or `admin`.
- **Body**: `{ name, prompt, ... }`.

### PUT `/api/agent-skills/:id`
- **Auth**: `advanced` or `admin`.

### DELETE `/api/agent-skills/:id`
- **Auth**: `advanced` or `admin`.

---

## 3. MCP servers — `/api/mcp-servers/*`

### GET `/api/mcp-servers`
List all MCP servers, with each one's connection status and tool inventory. API keys are masked.

### GET `/api/mcp-servers/:id`
Single MCP server (masked).

### POST `/api/mcp-servers`
- **Auth**: `admin`.
- **Body**: `{ name, url, authMode, env?, ... }`.

### PUT `/api/mcp-servers/:id`
- **Auth**: `admin`. Preserves masked API keys.

### DELETE `/api/mcp-servers/:id`
- **Auth**: `admin`.

### POST `/api/mcp-servers/:id/connect`
Force reconnect and refresh the tool list.
- **Auth**: `admin`.

### POST `/api/mcp-servers/:id/test`
Test connectivity. Optional body `{ apiKey }` runs the test with a per-agent override key.
- **Auth**: any JWT (so users can validate their own keys before saving them in a plugin).

---

## 4. Prompt Inspector — `ALL /api/prompt-inspector/mcp`

Built-in plugin **Prompt Inspector** (`skill-prompt-inspector`) attaches the internal MCP server `mcp-prompt-inspector` (`agentContext: true`, so `X-Agent-Id` is forwarded and authorized at `edit` level by `createMcpHttpHandler`).

Tool `get_prompt_breakdown({ refresh?: boolean = true, max_items?: 1-200 = 20, format?: 'text' | 'json' })` reports on the **calling agent only**. The default text report limits each section to `max_items`. Choose `format: 'json'` for the complete `{ breakdown, extras }` object without the text report.

- **System prompt** split by section, in characters and estimated tokens (`ceil(chars / 4)`), largest first. Chat agents (`_buildSystemPrompt`), in prompt order: cached prefix `identity`, `plugins`, `available_skills`, `credentials`, `ask_agents`, `mcp_tools`, `code_search`, `mcp_unavailable`, `project`, `project_tree`. Then, after the prompt-cache boundary (`promptCache.ts`), the per-turn `loaded_skills`, `date`, `swarm`, `rag_docs`, `tasks`, plus `task_plan` once the per-turn plan is applied. Each chat section carries `cached: true|false` and the breakdown reports `stableChars` (the cacheable prefix; the boundary marker itself is never counted). CLI runners (`buildRunnerInstructions`): `identity`, `pulsar_tools`, `swarm`, `rag_docs`, `plugins`, `credentials`, `tasks`, `project`, plus `available_skills`, `loaded_skills`, `mcp_tools`, `code_search` and `mcp_unavailable` in lazy skill-loading mode. `available_skills` is the one-line catalogue of deferred skills (`skillLoading: 'lazy'`).
- **Items** inside sections: one per plugin or deferred skill (`detail`: `agent`, `board` or `agent+board`), one per MCP server in `mcp_tools` (`detail`: tool count), and one per reference document.
- **Chat project instructions** appear as an item in cached `project` when the checkout has `AGENTS.md` or, as a fallback, `CLAUDE.md` at its root. The item measures the single reminder to read that file before editing. The file contents stay out of the prompt. Chat checks the first available root listing and probes individual names only if the listing reaches its limit. The choice stays fixed for that agent's current checkout, including the absence of both files. A refreshed listing can still change the separate cached `project_tree` section.
- **Outside the prompt**: chat agents get the native tool schemas sent with every request (per tool, `load_skill` only in lazy mode). For CLI runners the inspector measures the default `list_mcps` response, including hints, unavailable servers and any Code Index guidance. Each per-server figure counts just that server's entry.

`refresh: false` returns the breakdown recorded when the last prompt was actually built (kept in memory, per agent, bounded). Each chat prompt build also logs `tokens by section: identity=… plugins=… mcp_tools=…` on the `📋 [System Prompt]` line. Source: `api/src/services/agentManager/promptBreakdown.ts`, `api/src/services/promptInspectorMcp.ts`.
