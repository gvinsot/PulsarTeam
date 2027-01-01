# UI Spec — Workflows tab

Route: `#tasks` (the default tab).
Renders: `frontend/src/components/TasksBoard.tsx` and components under `frontend/src/components/tasks/`.

---

## 1. Purpose

The Workflows tab displays Kanbans and project video campaigns side by side. Each Kanban has its own customizable workflow (columns + transitions), permissions and OAuth-connected plugins.

A task is the unit of work an agent executes; tasks move between columns either by user drag-and-drop or by workflow transitions (some transitions trigger an agent automatically).

---

## 2. Layout

The tab is split into:

1. **Board tabs** (top) — one tab per accessible Kanban or project campaign. The `+` button opens the type picker even when the project has no boards.
2. **Kanban toolbar** — search, filters (repo, agent), sort, mark-all-seen, create-task, deleted-tasks, workflow editor, share button.
3. **Kanban columns** — one column per workflow state. Cards are draggable within and across columns.

---

## 3. Board tabs and creation

- Each tab shows the board name, optionally an indicator of the user's share permission level (read / edit / admin) when the board is shared from another user.
- A numeric badge beside the board name counts tasks created via MCP or API that no human has opened yet. Opening a task detail in a visible browser tab acknowledges that task individually, including for read-only board members; simply opening the board, listing tasks or reading them through MCP/API does not. The first view is persisted and shared across board members. Counts include all columns regardless of UI filters, exclude deleted tasks and recurring rules, and disappear at zero. Existing MCP/API tasks start unseen when this tracking is introduced.
- A **Mark all seen (n)** button appears in the board toolbar while the active board has unseen tasks. It acknowledges every unseen task of that board in one call — including tasks hidden by the current filters — so the badge next to the board name disappears. Available to read-only members too, and hidden again once the count is zero.
- **New board** offers **Kanban** and **Video campaign**. A new Kanban starts with Todo, In Progress and Done. Under a project filter it is attached on creation. Admin Settings uses the same picker and lets admins customize Kanban columns before saving.
- Creating a campaign selects its project and opens the new tab. The picker offers projects the user administers and respects the current filter. If the campaign already exists, **Open campaign** selects it.
- Both types support tab ordering. Only Kanbans can be assigned to agents or tasks, shared independently or managed through the Kanban menu.
- Board context menu (`...`):
  - **Share** — opens `ShareBoardModal` (admin permission only).
  - **Workflow editor** — opens `WorkflowEditor` (edit permission).
  - **Plugins** — opens the `BoardPluginsTab` (edit permission).
  - **Delete** — confirms then DELETE. Hidden for the default board and for non-owners.

Switching tabs persists the selection in `localStorage`. A separate key for project boards preserves the last Kanban selection for the Agents filter.

---

## 4. Toolbar

| Control | Behavior |
|---|---|
| Search box | Filters task cards by case-insensitive substring on title and description. |
| Repo filter | Shows tasks whose `repoFullName` matches. Repos come from `getAvailableRepos` (union of board GitHub plugin + tasks). |
| Agent filter | Shows tasks whose `agentId` or `assigneeAgentId` matches. |
| Sort dropdown | `manual` (default — respects `position` field), `alphabetical`, `created`, `updated`, `status`. |
| Create task button | Opens `CreateTaskModal`. |
| Deleted tasks button | Opens `DeletedTasksPanel`. Admin sees all deleted tasks; users see their soft-deleted ones. |
| Workflow editor button | Opens `WorkflowEditor`. |
| Plugins (board) button | Opens `BoardPluginsTab`. |
| Share button | Opens `ShareBoardModal`. |

---

## 5. Kanban columns

Each column corresponds to a `workflow.column` entry on the board. The column header shows:
- Column name
- Count of cards
- Optional transition badges (e.g. "auto-run agent on entry")
- `+` shortcut to create a task pre-set to that column

Cards are sorted by `position` ascending within a column. Drag-and-drop:
- Within a column → updates `position` for the affected cards (PUT `/api/tasks/reorder`).
- Across columns → updates `column` (PUT `/api/tasks/:id`) and may trigger the workflow transition's action (e.g. assign an agent, run a command).
- Bulk-move (multi-select) → POST `/api/tasks/bulk-move`.

---

## 6. Task card

A card displays:
- Task type icon (feature / bug / chore / question)
- Title
- Truncated description preview
- Priority chip (if set)
- Assignee agent avatar + name. Clicking the name on a card or in task details opens the agent’s chat. The mobile Back button, desktop close button and browser Back return to the board. Closing a chat opened from the Agents list stays in Agents.
- Repository badge (`owner/repo`) and/or storage badge (`/Drive/path`)
- Recurring-run badge (`#N`) when the card is one run of a recurring rule
- Commit count badge (links to commit modal)
- Status indicator (running / stopped / error)
- Indigo “To review” badge with an eye icon for MCP/API tasks not yet opened by a human, matching the board tab counter. It disappears on first consultation, including when another board member opens the task; it is independent of the manual workflow flag and external-task approval.
- Blocked by a dependency: light pink background in both themes, with a link icon and the names of the blocking tasks. Active board filters do not affect it.

Clicking a card opens `TaskDetailModal`.

---

## 7. Task detail modal

Modal with two main areas:

### 7.1 Header
- Editable title (saved on blur)
- Status dropdown (with available transitions according to workflow)
- Assignee dropdown (agents visible on the board)
- Delete button (soft-delete; restorable from deleted panel for 90 days by default)
- Stop button (cancels a running execution; PUT `/api/agents/:agentId/tasks/:taskId` or POST `/api/tasks/:id/stop` as fallback)
- Resume / Clear-stopped action when the task is in `error` or `stopped` state
- Refine button (sends the task to a dedicated refining agent and rewrites the description)

### 7.2 Body
- **Description / instructions** — editable markdown.
- **Type** — feature / bug / chore / question.
- **Priority** — low / medium / high / urgent.
- **Due date** — optional date picker.
- **Repository** — picker of repos accessible via the board's GitHub plugin (`getBoardAvailableRepos`).
- **Storage** — picker of OneDrive/Drive roots accessible via the board's OneDrive plugin (`getBoardAvailableStorages`).
- **Recurrence** — ticking it turns this card into the first run of a recurring rule (period, overlap policy, run retention). The rule itself lives off the board, in the **Recurring tasks** panel (toolbar ↻); each period spawns a NEW card rather than resetting this one.
  - In **Recurring tasks**, select **Edit** to change the description, schedule or both. Saving a new or empty description applies to future runs only. Existing cards keep their descriptions.
- **Dependencies / Parents** (also in `CreateTaskModal`) — search for tasks of the board that this one waits for, or that wait for it. Each link has a **required step** (that step or a later one) and the **step at which it blocks** (default: every step). See `specs/api/tasks.md`.
- **Manual flag** — when set, the workflow will not auto-route this task.
- **Transfer to another agent** — POST `/api/agents/:id/tasks/:taskId/transfer`.
- **Commits panel** — list of linked commit hashes. Each commit row opens `AllCommitsDiffModal` to display the diff fetched via `GET /api/tasks/:id/commits/:hash/diff`.
- **Modifications tab** — what the task changed. A segmented control switches between:
  - **Commits** — the linked commits' diffs, same view as `AllCommitsDiffModal` (shared `CommitsDiffPanel`: per-file patches, +/- totals, revert flow);
  - **Drive files** — Google Drive / OneDrive items written by the task's runs (`task.storageChanges`), grouped by provider: action (created / modified / deleted / folder created), path, number of writes, time of the last write, and a link to open the item. They are recorded by the Drive MCP write tools (`upload_file`, `create_folder`, `delete_item`) on the task the agent is running at that moment (`api/src/services/taskStorageChanges.ts`); writes made outside a live run are not attributed.
- **History panel** — modification history (`GET /api/tasks/:id/history` and `ExecutionLogEntry` items rendered inline).
- **GitHub activity** — opens `GitHubActivityModal` to show repo commits and tags in the 30-day window.

---

## 8. Workflow editor

A modal that lets a user with edit permission rebuild the board's workflow.

- Add / rename / delete columns.
- Drag to reorder.
- Per-column configuration:
  - **On-entry action** — pick an agent (by name or role) and supply instructions; on transition, a task is automatically queued on that agent.
  - **Display options** — color, icon.
  - **Auto-retry** — see below.
- Save → PUT `/api/boards/:id/workflow` (increments the workflow version).

### Column auto-retry

Each column card has a collapsible **Auto-retry** panel (summary shown when collapsed, e.g. "every 30 min · instruction after 120 min"):

- **Re-run every (min)** — while a task stays in the column and is idle, the column's flow (its on-enter / conditional transitions) is re-run **from the entry**, every N minutes. The clock starts when the task enters the column, then restarts at each re-run.
- **Max re-runs** — optional cap on those periodic re-runs (0 = no limit).
- **Extra instruction after (min in column)** + instruction text — once the task has been in the column that long, the flow is re-run once with the instruction appended to every run-agent action of the column. The instruction stays appended for later re-runs while the task remains in the column.

Rules (engine: `api/src/services/workflow/columnAutoRetry.ts`, driven by the periodic recheck):
- Leaving the column resets everything (a DB trigger resets `tasks.column_entered_at` and `tasks.column_timer` on every status change).
- Never fires for a running, watching, stopped, manual, error or unapproved external task. A periodic re-run is also skipped while the chain already waits for an agent; the escalation is not.
- A column without any on-enter / conditional transition has nothing to re-run; the panel warns about it.
- Each re-run is recorded in the task history (`auto_retry` with its number, or `auto_retry_escalation`) and shown in the timeline.
- Saving is refused when an escalation delay has no instruction.

The default board's workflow is read-only.

### Loop protection

A task that keeps coming back to the same column with nobody involved is put in error instead of starting another lap (engine: `api/src/services/workflow/loopBreaker.ts`). Typical case: an agent that cannot work sends its card back to `Todo`, whose on-enter action moves it straight to `In Progress` again.

- **Limit**: 5 automatic entries into one column within 30 minutes. The next one puts the card in error, in that column, with the message "Workflow loop stopped…", and raises an agent error alert.
- **What counts**: moves made by the workflow, by an agent, or through MCP on a board-level task. The count is read from the task history, so it survives a restart.
- **What resets it**: a move by a user, a Stop, or any move out of the error state. Resuming the card after fixing the cause therefore starts a fresh count.
- Columns without on-enter or conditional transitions never trigger it. Slower loops (code → review → code) stay under the limit.

### Agent selection on shared boards

Workflow execution, automatic assignment and automatic role routing use agents
on the task's own board, including agents owned by another user. The board's
project link defines their shared project; an agent's working repository is only
a selection preference. Agents from another board are never eligible, even if
that board belongs to the same project. Role, enabled state, availability and
active-run reservations still apply. Legacy tasks without a board retain their
owner scope.

### Decision model action

In Admin → LLM Configurations, choose **Decision model (Jev / System One)**.
The form pre-fills AIFabric's `d3-mini` and
`http://llamacpp-decision-service:8000`; no API key is required for this service.
The endpoint and model can be changed for Jev or another System One service.
Chat/agent settings exclude decision models.

In the workflow editor, add **Route with a decision model** to a column's
on-entry or conditional actions. Select the model, enter a decision question,
then choose at least two destination columns and describe when each should be
selected. Set the minimum confidence (default 0.6) and optionally choose a
fallback column for uncertain results. Calibrate the threshold on real tasks.

The decision reads the title, description, type and priority. No agent is started.
Without a fallback, an uncertain answer stops the workflow for manual review;
service errors or malformed answers also stop with an error. The task timeline
shows the decision, confidence and destination, with details on click. A decision
action ends the chain; actions on entry to the chosen column run normally.

---

## 9. Board plugins tab

OAuth and credential management scoped to the active board. Plugins set up here are available to **every agent on the board** without per-agent OAuth.

For each supported integration (GitHub, OneDrive, Gmail, Outlook, Drive, Slack, Jira, WordPress, S3):
- Status indicator: connected / not connected, plus the connected identity (username, email, …).
- Connect / Disconnect actions.
- Test connection action.

---

## 10. Share board modal

Visible only with **admin** permission on the board (typically the owner).

- Lists current shares: user + permission level + revoke button.
- Add a share: pick a user by username, choose permission level (read / edit / admin).
- Self-share and owner-share are blocked.
- All actions are recorded in the board's audit log.

---

## 11. Deleted tasks panel

A side panel listing soft-deleted tasks. Each row shows the title, when it was deleted, who deleted it, and offers:
- **Restore** (admin-only on most installs) → POST `/api/tasks/:id/restore`.
- **Permanently delete** (admin) → DELETE `/api/tasks/:id/permanent`.

An admin **Purge** action removes all tasks older than N days (default 90). Audit-logged.

---

## 12. Real-time updates

The board listens for these WebSocket events:

| Event | Effect |
|---|---|
| `task:created` / `task:updated` / `task:deleted` | Mutate the task list and re-render Kanban. |
| `task:moved` | Re-place the card without reload. |
| `agent:updated` | Used to update assignee avatars and the running indicator on cards. |
| `board:updated` | Apply workflow or sharing changes to the active board. |

Long-running agent executions also surface live status on the card (e.g. running spinner) via `agent:status` events.

---

## 13. Permissions

| Action | Required |
|---|---|
| View board | Owner or any share level |
| View tasks | Same |
| Create a task | Edit or admin share |
| Edit / move / delete a task | Edit or admin share |
| Edit workflow | Edit or admin share |
| Configure board plugins | Edit or admin share |
| View video campaign status and publication history | Project reader |
| Configure, pause, disconnect or reconcile a video campaign | Project owner or system admin |
| Share board / change shares | Admin share |
| Delete board | Owner (with admin) |
| Restore / permanently delete a task | Admin role (system) |
| Purge tasks | Admin role (system) |

## Video campaigns

The **Video campaign** tab displays the project name and opens the campaign directly. Each project can have one campaign even if it has no Kanbans. Existing campaigns appear automatically. Select Instagram Reels or YouTube. Each network has its own catalog URL, cadence, connection and publication history. Configure the catalog and hours between releases. Enter clip IDs already published on that network before enabling the schedule.

In production, enter the Instagram professional account’s long-lived token or the Google desktop OAuth credentials and refresh token for the chosen channel. Pausing keeps the connection and history. Disconnecting removes the credentials and pauses the schedule. In preview environments the campaign checks the next video without requesting credentials or publishing.

When the catalog runs out, add a new clip to the catalog. If a publication needs review, check the network account for that clip. Mark it as published if present or retry if absent. Refresh the panel to retrieve the latest status.


Task creation and task details expose **CPU** and **GPU** selectors.
All CPU/GPU combinations can be saved without a matching runner. Apple Silicon
CPUs select and lock the Apple Silicon GPU. Automatic uses the default runner.
The selectors are disabled while the task is running. A legacy hostname binding
is shown until the user selects a new placement.
