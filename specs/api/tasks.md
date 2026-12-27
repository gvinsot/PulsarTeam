# Tasks — `/api/tasks/*`

Source: `api/src/routes/tasks.ts`. All routes require JWT. Per-agent task management lives under `/api/agents/:id/tasks` (see [agents.md](agents.md)); this file covers the **global** task router used by the Kanban board for cross-agent, cross-board operations.

---

## 1. Querying

### GET `/api/tasks`
List tasks the caller can see. Scoped to boards the user owns or has been shared.
- **Query**: any of `board_id`, `agent_id`, `status`, `project`, `repo_full_name`.
- The default list includes agent and assignee names, `humanViewedAt`, `reasoningEffort`, `trustLevel`, `securityFlags` and `storageChanges`. Use `include=history` for the history or `view=summary` to omit both history and commits.
- **Never returns recurring rules** (`is_template`) — see §3.

### GET `/api/tasks/:id/history`
Modification history of a task (each entry shows previous → next values, author, timestamp).
- **Auth**: JWT + access to the task's board.

### GET `/api/tasks/:id/loop-metrics`
Indicators of the native agentic loop (sandbox / non-CLI agents) for this task,
folded from the `type: "loop-metrics"` history entries written once per agent turn.
- **Auth**: JWT + access to the task's board.
- **Response 200**: `{ turns, reminders, llmCalls, toolRounds, toolCalls, failedToolCalls,
  truncatedToolCalls, inputTokens, outputTokens, durationMs, avgToolContextShare,
  peakToolContextShare, toolBudgetHits, errorTurns, byTool[], lots[][], firstAt, lastAt,
  turnsDetail[] }`. Each turn lists its calls (`name, durationMs, success, exitCode,
  outputChars, sentChars, truncated`). A failed call is `success: false` **or** a non-zero
  `exitCode`. `lots` holds the `AGENT_LOOP_V2_LOT{n}` flags active when recorded
  (`[]` = baseline), so runs before and after a lot can be compared.
- `GET /api/agents/tasks/stats` returns the board-wide aggregate as `loopMetrics`
  (`byLots.baseline` vs `byLots["lots:1+2"]`…), or `null` when no native turn ran.

### GET `/api/tasks/:id/commits/:hash/diff`
Fetch the diff of a commit linked to the task, via the board's GitHub plugin OAuth.
- **Response 200**: `{ commit, files: [{ filename, additions, deletions, patch }] }`.
- **Errors**: 404 if the board has no GitHub plugin or the repo is unknown.

### GET `/api/tasks/project-stats`
Per-project task stats aggregated across the user's boards.
- The optional `days` parameter defaults to 30. The window includes today and the preceding 1–90 days.
- The response is `{ projects: [{ id, name, total, done, active, waiting, bugs, features, completion, daily }] }`. Each day with activity has a `{ date, created, completed }` entry in chronological order, using the database calendar.

### GET `/api/tasks/stats`
Returns `{ total, active, deleted, deletionRate30d }` for visible tasks excluding recurring rules. The rate is the percentage of all tasks deleted in the last 30 days.

---

## 2. Mutation

### PUT `/api/tasks/reorder`
Send `{ orderedIds: string[] }` with 1–2000 distinct task UUIDs in the desired order. Every card requires edit access through its board or, for a board-less card, its owning agent. Only admins can reorder orphans.

The API writes zero-based positions atomically and returns `{ ok: true, count }`. Invalid or duplicate IDs return 400, denied access returns 403, and missing, deleted or template rows return 404. A change to the board, owner or eligibility between the lookup and the write returns 409. No positions change on these errors.

### PUT `/api/tasks/:id`
Update any subset of: `title, description, column, agentId, type, priority, dueDate, boardId, position, isManual, recurrence`.
- **Auth**: JWT + task access (board-scoped).
- **Side effects**: writes a row to the task audit log; triggers any workflow transition action attached to the new column.
- After field validation, `recurrence` updates a separate rule. Enabling it creates a rule and links the card as its first run, or edits the existing rule. Disabling it deletes the rule and keeps the runs. See §3.

### POST `/api/tasks/bulk-move`
Move many tasks at once between boards/columns.
- **Body**: `{ taskIds: string[], boardId, column }`.
- **Side effects**: audit-logged; may trigger auto-refine on each task.

### POST `/api/tasks/:id/stop`
Task-level stop. Clears the `actionRunning*` fields even if the executor agent has been recycled or no longer exists. Used as a fallback when the agent-level stop button does nothing (see commit `cf9d3a2`).
Persists `executionStatus = stopped` before cancelling the local executor's native
turn or interrupting its CLI. Native cancellation also ends pending tool waits and
prevents delayed retries; it does not interrupt an unrelated run on that agent.

### PATCH `/api/tasks/:id/clear-stopped`
Clear the `executionStatus = stopped` flag and reset the circuit breaker so the task is eligible for execution again. If the task was in `error`, it is set back to `active`.

### DELETE `/api/tasks/:id`
Soft-delete a task. Returns 409 if the agent is currently executing it.
- **Side effects**: sets `deleted_at`, `deleted_by`. Audit-logged.

---

## 3. Recurring rules

A recurring task is **two** things: a *rule* (a `tasks` row with `is_template`, carrying the schedule in `recurrence`) and the *runs* it spawns (ordinary tasks with `template_id` + `occurrence_seq`). The rule never appears on a board, is never executed, and is filtered out of every other task query; each due date spawns a fresh run with an empty history, and finished runs are deleted by the rule's own retention settings.

This replaced resetting one row in place, which grew that row's history, commits and audit trail without bound and could yank back a run still in flight.

Schedule fields (`recurrence`): `period`, `intervalMinutes`, `originalStatus` (the column runs start in), `onOverlap` (`skip` — the default — or `spawn`), `historyRetentionDays` (delete finished runs older than N days), `keepLastOccurrences` (keep only the N most recent finished runs). `lastResetAt`, `occurrenceCount` and `lastOccurrenceId` are maintained server-side.

### GET `/api/tasks/templates`
List recurring rules.
- **Query**: `board_id?` — without it, every rule on a board the caller can see.
- **Response 200**: rules with `nextRunAt`, `unfinishedRuns` and the 5 most `recentRuns`.

### GET `/api/tasks/templates/:id/runs`
The runs a rule has spawned, newest first.
- **Query**: `limit?` (default 50, max 200).

### PUT `/api/tasks/templates/:id`
Edit a rule: `{ title?, description?, recurrence? }`. Omitted schedule fields keep their current value, so a partial edit cannot rewind the clock or reset the retention. `recurrence: { enabled: false }` deletes the rule and answers `{ ok: true, deleted: true }`.

### POST `/api/tasks/templates/:id/run`
Start one extra run now, **without** moving the schedule.
- **Response 200**: the created task.

### DELETE `/api/tasks/templates/:id`
Stop the rule. The runs it already spawned are kept.

---

## 4. Admin operations

### GET `/api/tasks/deleted`
List soft-deleted tasks.
- **Auth**: JWT + `admin`.

### POST `/api/tasks/:id/restore`
Restore a soft-deleted task.
- **Auth**: JWT + `admin`.

### DELETE `/api/tasks/:id/permanent`
Hard-delete (irreversible).
- **Auth**: JWT + `admin`.

### GET `/api/tasks/audit`
Paginated task audit log.
- **Auth**: JWT + `admin`.
- **Query**: `limit?` (1–200), `offset?`.

### POST `/api/tasks/purge`
Hard-delete tasks soft-deleted more than N days ago.
- **Auth**: JWT + `admin`.
- **Body**: `{ days?: number }` (default 90).
- **Side effects**: audit-logged.


### Swarm placement

`GET /api/tasks/runner-nodes` returns configured runner/node pairs and their
optional `hardware` object derived from Swarm labels and their current `online` status. Both task creation routes
and `PUT /api/tasks/:id` accept `runnerHardware: {cpu, gpu}` or null (automatic).
CPU values are `amd-x64`, `intel-x64`, `arm64` and `apple-silicon`. GPU values
are `none`, `rocm`, `nvidia` and `apple-silicon`. An Apple CPU requires the
Apple GPU. Validation accepts hardware unavailable in the deployment.
Legacy `runnerNode` bindings remain supported. Editing the hardware replaces
the old binding. Recurring tasks inherit the same selection. At launch the
executor probes matching endpoints, reuses a healthy current node, and reports
a placement error if none are reachable. Its PTY and workspace stay on the
chosen endpoint for the run.

### Dependencies

`dependencies: [{ taskId, requiredStatus, appliesTo }]` (max 50) is accepted by both
task creation routes and `PUT /api/tasks/:id`, where it replaces the whole list; reads
return it. It holds the task back until `taskId` has reached the column
`requiredStatus`, or a later one in board order. `appliesTo` is the column of the
blocked task the dependency applies to; `null` (default) means every column.

- **Validation (400)**: tasks of the same board, existing columns, no cycle.
- **Effect**: while blocked, the column's workflow actions, auto-assign, retries and
  explicit runs do not start. A run in progress is not interrupted and the card can
  still be moved. The workflow recheck (every ~5 s) starts the column once unblocked.
- A dependency that is deleted or moved to another board stops blocking. An errored one
  keeps blocking. Tasks in `done` or `error` are never blocked themselves.
- "Parents" are the tasks whose `dependencies` name this one: edit them on the parent.
- **MCP**: every `update_task` (Management, Swarm API, and the gateway given to CLI agents) takes
  `set_dependencies: [{ task_id, required_status, applies_to? }]`, which adds an entry or
  replaces the one on the same task, and `remove_dependencies: [task_id]`. Unnamed entries
  are kept, steps may be column labels, and the rules above apply. Agents are limited to
  their boards, and refused while confined to an external task. `create_task` (Admin,
  Management) takes `dependencies` in the same format; `get_task` returns the list.
- Column renames are applied to dependencies. Recurring rules and runs do not inherit them.

### Reasoning effort per task

Task creation and `PUT /api/tasks/:id` accept nullable `reasoningEffort` (`none`,
`minimal`, `low`, `medium`, `high`, `xhigh`, `max`). Reads return the stored override;
omission on update preserves it and `null` restores inheritance from the executor's
agent/LLM configuration. It is also copied to recurring occurrences. Existing task
edit permissions apply. The effective effort is resolved for each execution without
changing the agent's saved settings.
