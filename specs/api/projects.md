# Projects — `/api/projects/*`

Source: `api/src/routes/projects.ts`. All routes require JWT.

A **project** is a logical grouping of one or more boards. Projects are the level at which the UI filters every other tab.

---

## 1. CRUD

### GET `/api/projects`
List projects. Each row is enriched with board count, repo count, storage count.

### GET `/api/projects/:id`
Single project with its boards, repos, and storages.
- **Auth**: project read.

### POST `/api/projects`
Create. Body: `{ name, description?, rules? }`.
- **Auth**: `advanced` or `admin`.

### PUT `/api/projects/:id`
Update. Owner or admin only.

### DELETE `/api/projects/:id`
Delete. Project admin only (typically owner).

---

## 2. Project ↔ board linking

### GET `/api/projects/:id/boards`
Boards attached to the project.

### POST `/api/projects/:id/boards/:boardId`
Link a board.
- **Auth**: project edit + board admin.

### DELETE `/api/projects/:id/boards/:boardId`
Unlink a board.

---

## 3. Repos & storages per board

### GET `/api/projects/boards/:boardId/repos`
Repositories already referenced by tasks on the board.

### GET `/api/projects/boards/:boardId/storages`
Storage roots referenced by tasks.

### GET `/api/projects/available-repos`
Union of repos available to the user across every accessible board.

### GET `/api/projects/boards/:boardId/available-repos`
Repos reachable via the board's GitHub plugin OAuth.

### GET `/api/projects/boards/:boardId/available-storages`
Storage roots reachable via the board's OneDrive plugin OAuth.

---

## 4. GitHub helpers (board-scoped)

These routes proxy GitHub queries using the board's GitHub plugin token, with server-side caching.

| Endpoint | Cache | Description |
|---|---|---|
| `GET /api/projects/github-activity/:owner/:repo` | 1 min | Commits & tags within the last 30 days. |
| `GET /api/projects/github-branches/:owner/:repo` | 15 min | List of branches. |
| `GET /api/projects/github-tree/:owner/:repo/:ref` | 5 min | Recursive file tree of a ref. |
| `GET /api/projects/github-blob/:owner/:repo/:sha` | 5 min | Explorer preview by blob SHA from the tree (40 hex characters, or 64 for SHA-256 repositories). Requires board read access via `?boardId=`. Returns `{ content, isBinary }` with null content for binary files or files over 1 MiB. |
| `GET /api/projects/github-file/:owner/:repo/:ref/*` | 5 min | File content; binary files are flagged. |

## Publication vidéo

Les réglages et les publications appartiennent à un projet et à son environnement. Le tableau « Campagne vidéo » se crée via `POST /api/boards` avec le type `video_campaign` et le champ `projectId`. Chaque projet dispose au maximum d’un tableau de ce type, indépendant des Kanbans. La configuration directe d’un canal par API ou MCP crée aussi ce tableau s’il manque. Un canal représente une destination YouTube ou Instagram.

| Méthode | Chemin après `/api/projects/:id` | Accès | Action |
| --- | --- | --- | --- |
| GET | `/social` | Lecture du projet | Lis les canaux, leur prochaine échéance et les reçus. |
| PUT | `/social/:provider` | Administration du projet | Configure un canal ou renouvelle sa connexion. |
| DELETE | `/social/:provider` | Administration du projet | Arrête le canal et révoque sa connexion locale. |
| POST | `/social/:provider/resolve` | Administration du projet | Décide de la suite pour une vidéo en attente de vérification. |

Utilise `instagram` ou `youtube` pour `:provider`.

Pour configurer un canal, envoie `catalogUrl`, `intervalHours` (entier de 1 à 8760) et `enabled`. Le catalogue doit avoir une URL HTTPS publique. Utilise la liste facultative `alreadyPublished` pour marquer les identifiants de clips déjà diffusés.

En production, connecte le compte avant d'activer le canal. Envoie le jeton Instagram longue durée dans `credentials.accessToken`. Pour YouTube, envoie `credentials.clientId`, `credentials.clientSecret` et `credentials.refreshToken`. Le serveur vérifie l'identité et les droits de publication. Il chiffre les identifiants. Pour renouveler une connexion, sélectionne le même compte. Omettre `credentials` conserve la connexion.

Hors production, le mode aperçu accepte un canal sans connexion. Il refuse les identifiants.

La lecture retourne `{previewOnly, channels}`. Chaque canal expose `provider`, `catalogUrl`, `intervalHours`, `enabled`, `connected`, `lastStatus`, `nextRunAt`, `accountLabel` et `deliveries`. Chaque reçu expose `clipId`, `status` et `remoteId`. La déconnexion conserve le nom du compte et les reçus.

Pour un reçu `review`, vérifie la vidéo sur la plateforme. Envoie `{clipId, decision: "published"}` si elle existe. Envoie `{clipId, decision: "retry"}` pour autoriser un nouvel envoi. Une mutation réussie retourne `{success: true}`. Un canal occupé retourne HTTP 409.

La lecture exige l'accès en lecture au projet (propriétaire, admin, ou accès à un de ses boards). Les mutations exigent l'administration du projet (propriétaire ou admin). Les canaux créés avant le passage aux projets ont rejoint le projet de leur board ; si plusieurs boards d'un même projet avaient un canal pour la même plateforme, le canal connecté est conservé et les autres sont détachés et mis en pause.
