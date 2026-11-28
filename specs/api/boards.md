# Boards — `/api/boards/*`

Source: `api/src/routes/boards.ts`. All routes require JWT. Many enforce a per-board share permission (`read`, `edit`, `admin`) in addition to the caller's global role.

---

## 1. Browsing

### GET `/api/boards`
List boards the caller owns or has been shared.
- **Response 200**: `Board[]` with `permission` (`read|edit|admin`) and `isOwner` flag.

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
Create a board.
- **Body**: `{ name, workflow?, filters?, projectId? }`. If `workflow` is omitted, a default workflow is generated.
- **Side effects**: caller becomes owner with `admin` permission; audit-logged.

### PUT `/api/boards/:id`
Update top-level board fields (name, filters, project link).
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
Get the plugins linked to the board, plus the MCP authentication configuration.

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

Les réglages et les publications appartiennent à un board et à son environnement. Un canal représente une destination YouTube ou Instagram.

| Méthode | Chemin après `/api/boards/:id` | Accès | Action |
| --- | --- | --- | --- |
| GET | `/social` | Lecture | Lis les canaux, leur prochaine échéance et les reçus. |
| PUT | `/social/:provider` | Administration | Configure un canal ou renouvelle sa connexion. |
| DELETE | `/social/:provider` | Administration | Arrête le canal et révoque sa connexion locale. |
| POST | `/social/:provider/resolve` | Administration | Décide de la suite pour une vidéo en attente de vérification. |

Utilise `instagram` ou `youtube` pour `:provider`.

Pour configurer un canal, envoie `catalogUrl`, `intervalHours` (entier de 1 à 8760) et `enabled`. Le catalogue doit avoir une URL HTTPS publique. Utilise la liste facultative `alreadyPublished` pour marquer les identifiants de clips déjà diffusés.

En production, connecte le compte avant d'activer le canal. Envoie le jeton Instagram longue durée dans `credentials.accessToken`. Pour YouTube, envoie `credentials.clientId`, `credentials.clientSecret` et `credentials.refreshToken`. Le serveur vérifie l'identité et les droits de publication. Il chiffre les identifiants. Pour renouveler une connexion, sélectionne le même compte. Omettre `credentials` conserve la connexion.

Hors production, le mode aperçu accepte un canal sans connexion. Il refuse les identifiants.

La lecture retourne `{previewOnly, channels}`. Chaque canal expose `provider`, `catalogUrl`, `intervalHours`, `enabled`, `connected`, `lastStatus`, `nextRunAt`, `accountLabel` et `deliveries`. Chaque reçu expose `clipId`, `status` et `remoteId`. La déconnexion conserve le nom du compte et les reçus.

Pour un reçu `review`, vérifie la vidéo sur la plateforme. Envoie `{clipId, decision: "published"}` si elle existe. Envoie `{clipId, decision: "retry"}` pour autoriser un nouvel envoi. Une mutation réussie retourne `{success: true}`. Un canal occupé retourne HTTP 409.
