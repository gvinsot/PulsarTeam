# Code Index — `/api/code-index/*`

Source: `api/src/routes/codeIndex.ts`. All routes require JWT.

The code-index service crawls a repository, extracts symbols, builds an embedding store, and exposes search endpoints over HTTP and over MCP (`ALL /api/code-index/mcp`).

---

## 1. Indexing

### POST `/api/code-index/index-folder`
Index a folder on disk (must be readable by the API process).
- **Body**: `{ path, repoName }`.
- **Response 200**: `{ filesIndexed, symbols, repoId, ... }`.

### POST `/api/code-index/index-project`
Trigger a background index pass on a project's source folder. The folder is looked up in `REPOS_BASE_DIR/<project>` and validated against an allow-list to prevent path traversal.
- **Body**: `{ projectName }`.
- **Response 202**: fire-and-forget.

### POST `/api/code-index/repos/:repoId/update-files`
Incremental re-index, capped at 100 files per call.
- **Body**: `{ files: [{ path, content? }] }` — when `content` is omitted, the file is re-read from disk.

### DELETE `/api/code-index/repos/:repoId`
Invalidate/delete the repository's index.

---

## 2. Browsing

### GET `/api/code-index/repos`
List indexed repos.

### GET `/api/code-index/repos/:repoId`
Repo summary (file count, symbol count, etc.).

### GET `/api/code-index/repos/:repoId/file-tree`
Hierarchical file tree.

### GET `/api/code-index/repos/:repoId/file-outline`
Symbol outline for a file.
- **Query**: `filePath`.

### GET `/api/code-index/repos/:repoId/symbol`
Fetch a single symbol by ID.
- **Query**: `symbolId`, `verify?` (boolean), `contextLines?`.

---

## 3. Search

### GET `/api/code-index/repos/:repoId/search-symbols`
Symbol-name search.
- **Query**: `query`, `topK?`, `kind?: 'function'|'class'|'method'`.

### GET `/api/code-index/repos/:repoId/search-semantic`
Embedding-based semantic search.
- **Query**: `query`, `topK?`.

### GET `/api/code-index/repos/:repoId/search-text`
Plain text/regex search.
- **Query**: `query`, `topK?`.

---

## 4. References (call/import graph)

Built at indexing time: every file stores its imports and identifier occurrences (calls, imports, member accesses). Queries resolve them against the target symbol and rank each hit by confidence (`high` = resolved through an import or the same file/class, `medium` = probable, `low` = shares the name only). `graphAvailable: false` means the index predates the graph — re-index.

### GET `/api/code-index/repos/:repoId/references`
Every reference to a symbol.
- **Query**: `symbolId`, `limit?` (1-1000, default 100), `minConfidence?: 'high'|'medium'|'low'`, `includeImports?` (boolean, default true).
- **Response 200**: `{ symbol, graphAvailable, total, truncated, references: [{ filePath, line, kind: 'call'|'import'|'reference', confidence, receiver?, enclosingSymbol, preview }] }`.

### GET `/api/code-index/repos/:repoId/callers`
The symbols calling a function/method/class constructor.
- **Query**: `symbolId`, `limit?`, `minConfidence?`.
- **Response 200**: `{ symbol, graphAvailable, totalCalls, total, truncated, callers: [{ caller: { id, qualifiedName, kind, filePath, startLine } | null, filePath, lines, confidence }] }` — `caller: null` groups module-level calls of a file.

---

## 5. MCP

### ALL `/api/code-index/mcp`
JSON-RPC MCP endpoint that exposes the same operations as tools, for agents to invoke directly (including `find_references`, `find_callers`, and the freshness tools `ensure_indexed`, `sync` and `check_freshness`, the raw-code grep `search_fulltext`, the file finder `find_files`, and a `pathPrefix` prefix/glob filter on every search; search responses carry a `freshness` block). Tool reference: `api/src/services/codeSearch/README.md`.

### Steering agents towards the index
Agents tend to fall back to `grep`/`find`. When the Code Index server is attached, the same directive from `api/src/services/codeIndexGuidance.ts` tells them to prefer it and names the shell command each tool replaces. It reaches agents in four places: the MCP server `instructions` (read by MCP-native clients), a `--- Code Search ---` block after the `--- MCP Tools ---` prompt section (chat agents), a `code_search` field in the gateway's `list_mcps` result (CLI runner agents), and the built-in `Code Index` / coding skills. The tool descriptions of `ensure_indexed`, `search_fulltext`, `find_files`, `search_symbols`, `search_semantic`, `find_references` and `get_file_outline` also say which shell search they replace.

---

## 6. Storage and visible folders

- **Index storage**: `CODE_SEARCH_INDEX_ROOT`, default `<cwd>/.data/code-index`. The production image runs as uid 10001, which cannot write under `/app`, so the Dockerfile sets `CODE_SEARCH_INDEX_ROOT=/home/pulsar/.cache/code-index`. The index is a rebuildable cache (no volume). An unwritable root fails with `Code index storage "…" is not writable … Set CODE_SEARCH_INDEX_ROOT`.
- **Allowed roots**: `CODE_SEARCH_ALLOWED_ROOTS` (comma-separated), plus `REPOS_BASE_DIR` when set. Default: the working directory and its parent, but never the filesystem root (in the image the parent of `/app` is `/`, which would expose the whole container).
- **Agent projects are indexed from a server-side mirror.** The service runs inside `team-api`, which mounts no project volume; agent workspaces live in runner containers. When `ensure_indexed` gets a folder that is not on the API host (e.g. `/projects/<owner>/<repo>`) and the MCP call carries an agent (`X-Agent-Id`), the API shallow-clones (or fetches) the agent's **current project** from GitHub into `CODE_SEARCH_MIRROR_ROOT` (default: `code-index-mirrors` next to the index root, i.e. `/home/pulsar/.cache/code-index-mirrors` in the image) with the agent's GitHub credentials, then indexes it (`api/src/services/codeIndexMirror.ts`). A mirror is fetched at most every 30 s; `sync` on a mirror fetches it first. It holds the remote default branch only: unpushed workspace changes are not in it, and the tool output says so.
  - Only the agent's own project can be mirrored (another path fails with `Code Index can only mirror your current project …`). The token goes through `GIT_CONFIG_*` env (`http.extraHeader`), never argv, URL or `.git/config`.
  - Mirrors are a private root: in the MCP only agents whose current project is the mirrored one can list, search or index them; the REST readers (`/repos`, `/repos/:repoId/*`) hide them from non-admins.
  - Without agent context, or when the clone fails (private repo without a GitHub connection, network), the error tells the agent to use shell search instead of retrying.
