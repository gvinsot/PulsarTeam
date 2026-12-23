# Boards — `/api/boards/*`

Source: `api/src/routes/boards.ts`. All routes require JWT. Many enforce a per-board share permission (`read`, `edit`, `admin`) in addition to the caller's global role.

---

## 1. Browsing

### GET `/api/boards`
By default this lists owned and shared Kanbans for task and agent assignment. Rows include `share_permission` and `owner_username`.
Use `?includeProjectBoards=true` to get all tabs. Each Kanban then has `type: "kanban"`. Accessible project boards have the shape `{ id, type: "video_campaign", project_id, name }`. The name follows the project name and visibility follows project read access. Project board IDs cannot be used for Kanban operations.

### GET `/api/boards/unseen-task-counts`
Returns `{ [boardId]: count }` for the caller's owned and shared boards. Only live, non-template tasks with `source.type` equal to `mcp` or `api` and no recorded human view count. Zero-count boards are omitted. This read has no side effects.

### POST `/api/boards/:id/tasks/:taskId/viewed`
Requires a browser cookie session and read access to the board. Called only when a human opens an individual task detail in a visible browser tab. Atomically records its first human view, shared across all board members; repeated calls are harmless. Bearer/service credentials are rejected. Returns `{ success: true }`; a task missing from this board returns 404. Viewing does not approve an external task or change its workflow state.

### POST `/api/boards/:id/tasks/viewed-all`
Bulk form of the acknowledgement above, behind the board toolbar's "mark all as seen" button. Same guards (browser cookie session + read access); one atomic statement marks every task the board still counts as unseen. Returns `{ success: true, viewed: n }` where `n` is how many tasks were flipped (`0` when the badge was already clear), and emits `task:updated` for each of them.

### GET `/api/boards/:id`
Single board detail with `permission` and `isOwner`.

### GET `/api/boards/all`
List **every** board across all users.
- **Auth**: JWT + `admin`.

### GET `/api/boards/users`
List all users — used to populate the share autocomplete.

### GET `/api/boards/tasks/by-assignee/:agentId`
Tasks assigned to a given agent across all the agent's boards.

---

## 2. CRUD

### POST `/api/boards`
- `{ type?: "kanban", name?, workflow?, filters?, projectId?, skillLoading? }` creates a Kanban with the default workflow if omitted. The caller becomes the owner and the creation is audited. Specifying a project requires project edit access and attaches it in the same insert. Returns 201.
- `{ type: "video_campaign", projectId }` requires project administration. Returns the new project board (201) or the existing one (200). Creating the tab does not schedule publications. Use the [project social routes](projects.md#publication-vidéo) to configure channels.

### PUT `/api/boards/:id`
Update top-level board fields, including `skillLoading`. Both creation and
update accept `eager` or `lazy` (the default). This setting applies to agents
that have no explicit override.
- **Auth**: board edit. The default board is read-only.

### PUT `/api/boards/:id/workflow`
Replace the workflow (columns + transitions). Increments `workflowVersion`.
- **Auth**: board edit. Default board read-only.
- **Column auto-retry**: a column may carry `autoRetry: { intervalMinutes?, maxRetries?, escalateAfterMinutes?, escalationInstructions? }` (integers ≥ 0, each part off when absent/0; `escalateAfterMinutes` requires a non-empty `escalationInstructions`; unknown keys are rejected with 400). Semantics in `specs/ui/workflows.md` § "Column auto-retry".

### DELETE `/api/boards/:id`
Delete a board. Owner or admin only. Default board cannot be deleted.

---

## 3. Plugin & MCP auth

### GET `/api/boards/:id/plugins`
Get the plugins linked to the board, `skillLoading` and the MCP authentication configuration.

### PUT `/api/boards/:id/plugins`
Replace the plugin list.
- **Body**: `{ pluginIds: string[] }`.

### POST `/api/boards/:id/plugins/assign`
Add one plugin. Body: `{ pluginId }`.

### POST `/api/boards/:id/plugins/remove`
Remove one plugin. Body: `{ pluginId }`.

### PUT `/api/boards/:id/mcp-auth`
Update the MCP auth config (per-plugin OAuth tokens are scoped to the board).

---

## 4. Sharing

### GET `/api/boards/:id/shares`
List current shares.
- **Auth**: board admin.

### POST `/api/boards/:id/shares`
Share with another user.
- **Auth**: board admin.
- **Body**: `{ userId?, username?, permission: 'read'|'edit'|'admin' }`.
- An unknown email `username` pre-creates a credential-less account, `pending` admin approval (see [auth.md](auth.md#account-approval)): the invitee's first OAuth login adopts it and is refused until an admin approves it.
- **Errors**: 400 if trying to share with self or with the owner.

### PUT `/api/boards/:id/shares/:userId`
Change a share's permission level.

### DELETE `/api/boards/:id/shares/:userId`
Revoke a share. The shared user can also call this on themselves to leave the board.

---

## 5. Audit

### GET `/api/boards/:id/audit`
Returns the board's audit log: workflow edits, shares, plugin changes, etc.
- **Auth**: board admin.

## 6. Publication vidéo

Les campagnes vidéo appartiennent désormais aux projets. Voir [projects.md](projects.md#publication-vidéo).
