# Agents — `/api/agents/*`

Source: `api/src/routes/agents.ts`. All routes require JWT.

The agents router exposes agent CRUD, conversation control, **per-agent task management**, RAG documents, and plugin/MCP/skill assignment. Many routes additionally enforce board-level permissions: an agent is reachable only if the caller has at least `read` (for queries) or `edit` (for mutations) on the agent's board.

---

## 1. Agent lifecycle

### GET `/api/agents`
List every agent the caller can see (their own + agents on shared boards + global agents).
- **Response 200**: `Agent[]`.

### GET `/api/agents/:id`
Fetch a single agent. API keys in plugins are masked.
- **Auth**: JWT + board read.

### POST `/api/agents`
Create a new agent.
- **Auth**: JWT, role `advanced` or `admin`.
- **Body**: `{ name, role, model?, llmConfigId?, instructions?, icon?, color?, project?, boardId?, ... }`.
- **Side effects**: `ownerId` set to caller; emits `agent:created` on WS.

### PUT `/api/agents/:id`
Update an agent. Any field is optional.
- **Auth**: JWT + board edit, not `basic`.
- **Side effects**: emits `agent:updated`.

### Plugin loading

Both create and update accept `skillLoading` and `pinnedSkills`. An explicit
`eager` or `lazy` on the agent overrides the board. Send `null` to restore
inheritance. A new agent with no mode inherits from its board, with `lazy`
as the fallback (the default since migration `202612200003`: a full plugin and
MCP-signature dump cost every request thousands of tokens).

With `"skillLoading": "lazy"`, chat and CLI agents see a short **Available Skills**
list for plugins attached to the agent or its board. Set `pinnedSkills` to an
array of assigned plugin IDs to include their instructions and MCP signatures
on every turn. A plugin with `pinned: true` also loads in full, regardless of
the agent's pin list. Independent MCP servers remain available.

`load_skill({ id })` checks the current assignments and returns the plugin
instructions and the signatures for its servers. Agent credentials override
board credentials for the same server. Use `mcp_call` in chat or `call_mcp_tool`
on the CLI. The agent tracks loaded IDs for the current conversation or task.
A direct call to an authorized server whose deferred skill is not loaded yet
is **not executed**: the result (an error) carries that skill's instructions
and the signatures of every server bound to it, starting with the requested
server, and the agent repeats the call if it complies. Consent and safety rules
therefore always arrive before the first action. The skill counts as loaded
once delivered, even if signature discovery failed, so the repeated call runs.

The catalogue marks previously loaded entries with “loaded earlier, reload if
needed” even if compaction removed their tool traces. A pin or past load grants
no permissions. External tasks cannot call `load_skill`.

### DELETE `/api/agents/:id`
Delete an agent.
- **Auth**: JWT + board edit, not `basic`.
- **Side effects**: destroys the sandbox, emits `agent:deleted`.

---

## 2. Status & inventory views

### GET `/api/agents/statuses`
Lightweight per-agent status. Includes project + currentTask.
- **Query**: `project?`.

### GET `/api/agents/:id/status`
Status for a single agent.

### GET `/api/agents/by-project/:project`
Agents assigned to a given project.

### GET `/api/agents/project-summary`
All projects with their agent counts and assignments.

### GET `/api/agents/swarm-status`
Aggregated swarm status (counts per status + per project).

### POST `/api/agents/reset-instructions/:role`
Reset instructions for **every** agent in a given role to that role's template default.
- **Auth**: JWT + `admin`.

---

## 3. Conversation

### POST `/api/agents/:id/chat`
Send a message to the agent.
- **Body**: `{ message, images?: [{ name, contentType, dataBase64 }] }`.
- **Response 200**: `{ ok: true }` — the actual reply streams via WebSocket (`agent:stream:*`).
- **Side effects**: queues the prompt on the runner, marks the agent `busy`.

The sandbox executes native tools in the API. Each call gets a unique ID across
the prompt, including replayed history. A terminal task update ends the batch
immediately. Later calls in that batch are skipped and excluded from history
and metrics.

The context estimate reserves room for tool schemas on each model request.
If a task or workflow exceeds the context window after running tools, the API
can retry the model request once with shorter tool outputs and arguments.
The same turn keeps its tool results, repetition counters and round budget.
This recovery applies when the API manages context.

### GET `/api/agents/:id/history`
Full conversation history of the agent.

Sandbox user entries can include `inputEstimate: { messageTokens, contextTokens }`. Both counts estimate text at three characters per token for the first model request after truncation. The total includes tool schemas and the message itself. Image data is excluded.

### DELETE `/api/agents/:id/history`
Wipe history.

### POST `/api/agents/:id/reload-context`
Start from a fresh context. Used by the "New conversation" action in chat.
- **Response 200**: `{ success: true }`.
- **Side effects**: stops any in-flight request, wipes the history and runner sessions, closes the CLI session and MCP connections, and reloads the LLM configuration and file tree.

### DELETE `/api/agents/:id/history/after/:index`
Truncate history after `index` (exclusive). Used by the "rewind" action in chat.

### DELETE `/api/agents/:id/action-logs`
Clear the agent's structured action logs.

### POST `/api/agents/:id/stop`
Cancel any in-flight execution.
Native model and tool waits are released immediately. No remaining tools in the
batch or delayed model retries run after Stop; late output is ignored. A tool
already dispatched remotely may still finish its current operation. Chat clients
receive a normal stream end for a user stop, rather than a stream error.

### POST `/api/agents/:id/handoff`
Transfer the agent's current task to another agent with carried context.
- **Body**: `{ targetAgentId, context, taskId? }`.

### POST `/api/agents/broadcast/all`
Broadcast a message to every agent the caller can access.
- **Body**: `{ message }`.
- **Side effects**: emits `broadcast:*` events.

### PUT `/api/agents/project/all`
Bulk-reassign every accessible agent to a given project.
- **Body**: `{ project }`.

---

## 4. Per-agent tasks

These routes manage tasks **scoped to a specific agent**. The global `/api/tasks` router (see [tasks.md](tasks.md)) covers cross-agent and cross-board operations.

### POST `/api/agents/:id/tasks`
Create a task for the agent.
- **Body**: `{ title?, text|description, status?, type?, priority?, boardId?, repoFullName?, storage?, recurrence?, isManual? }`.
- **Response 201**: the created task — or, when `recurrence.enabled` is set, the FIRST RUN of the recurring rule that was created (the rule itself is not a card; see [tasks.md](tasks.md) §4).

### PATCH `/api/agents/:id/tasks/:taskId`
Update fields of a task.
- **Body**: any subset of `{ status, text, title, repoFullName, storage, recurrence, type, isManual }`. `recurrence` creates/edits/deletes the recurring RULE behind the task, never a field on the task itself.
- **Side effects**: if `status` changes, may stop the agent if it was running this task.

### DELETE `/api/agents/:id/tasks`
Clear all tasks for the agent.

### DELETE `/api/agents/:id/tasks/:taskId`
Delete one task. Returns 409 if the agent is currently executing it.

### POST `/api/agents/:id/tasks/:taskId/transfer`
Transfer a task to another agent.
- **Body**: `{ targetAgentId }`.

### PATCH `/api/agents/:id/tasks/:taskId/assignee`
Set or clear the task's `assigneeAgentId`.
- **Body**: `{ assigneeAgentId | null }`.

### POST `/api/agents/:id/tasks/:taskId/commits`
Link a git commit to a task.
- **Body**: `{ hash, message? }`.

### DELETE `/api/agents/:id/tasks/:taskId/commits/:hash`
Unlink a commit.

### POST `/api/agents/:id/tasks/:taskId/refine`
Synchronous AI refinement: a dedicated agent rewrites the task description.
- **Body**: `{ refineAgentId }`.
- **Response 200**: `{ task }` with refined `description`.

---

## 5. Task analytics (under `/api/agents/tasks/...`)

### GET `/api/agents/tasks/stats`
Task statistics across the swarm (`total`, `active`, `deleted`, `completionRate`).
- **Query**: `project?`.

### GET `/api/agents/tasks/stats/timeseries`
Daily created/completed time series.
- **Query**: `days?` (default 30, max 365).

### GET `/api/agents/tasks/stats/agent-time`
Time spent per agent across the window.

### GET `/api/agents/tasks/:id/history`
Modification history of a single task.

---

## 6. RAG documents

### POST `/api/agents/:id/rag`
Add a static RAG document.
- **Body**: `{ name, content }`.

### POST `/api/agents/:id/rag/url`
Fetch a URL and store it as a RAG document.
- **Body**: `{ url, name? }`.

### POST `/api/agents/:id/rag/:docId/refresh`
Re-fetch the URL of a URL-based RAG doc.

### DELETE `/api/agents/:id/rag/:docId`
Remove the doc.

---

## 7. Plugin / skill / MCP assignment

These routes attach things to an agent.

| Endpoint | Description |
|---|---|
| `POST /api/agents/:id/plugins` | Add a plugin. Body: `{ pluginId, userConfig? }`. |
| `DELETE /api/agents/:id/plugins/:pluginId` | Remove a plugin. |

### Interactive terminal input

The runner writes binary WebSocket frames to the shared PTY in order. A slow
write resumes at the first unwritten byte. Stop cancels stalled and queued
viewer writes. If the runner cannot deliver a frame in full, it sends
`{ "type": "error", "reason": "input_incomplete", "message": string }` to that
viewer and closes the connection without processing subsequent frames. The
client must not replay the failed frame because a prefix may have reached the CLI.

### Gemini CLI runner

`runner: "gemini"` selects the Google Gemini CLI service. It participates in
CLI task execution, terminal access, runner node pools and the admin agent-type
enable/disable setting. Per-agent Google LLM configuration supplies credentials
and an optional model; omitted configuration leaves the native CLI defaults.
The internal encrypted runner-config endpoint accepts `gemini` for persistence.

Gemini Google sign-in failures are latched as a redacted `auth_error` in the
runner's terminal session status. The terminal WebSocket forwards a text control
frame `{ "type": "auth_error", "message": string | null }` on attachment and
before subsequent PTY output when the diagnostic changes. A null message means
the session has no latched failure. Terminal redraws and reconnects do not clear
the diagnostic; a new task prompt or a new session clears it. Gemini's internal
authentication relaunch remains owned by the CLI supervisor, not Pulsar.
