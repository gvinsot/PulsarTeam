/**
 * "Use Code Index before grep" guidance, shared by every surface that shows
 * the Code Index MCP to an agent:
 *
 *  - the MCP server `instructions` (MCP-native clients such as CLI runners
 *    read them at initialize time),
 *  - the `--- MCP Tools ---` section of the chat system prompt,
 *  - the Pulsar Gateway `list_mcps` result (CLI runner agents),
 *  - the built-in skills in `data/skills.ts`.
 *
 * Agents tended to fall back to `grep -r` / `find` / `search_files` even when
 * the index was attached, which costs many more tokens and misses the
 * symbol/reference graph. The texts below name the shell command each tool
 * replaces, because "prefer X" alone was not enough to change the habit.
 */

/** Built-in id of the Code Index MCP server (see `data/mcpServers.ts`). */
export const CODE_INDEX_SERVER_ID = 'mcp-code-index';
/** Display name agents address the server by. */
export const CODE_INDEX_SERVER_NAME = 'Code Index';

/** Which Code Index tool replaces which shell habit. One line per mapping. */
export const CODE_INDEX_GREP_REPLACEMENTS: readonly string[] = [
  '`grep -rn "text"` / `rg` → search_fulltext (literals, error messages, comments, config; regex: true for a regex)',
  '`grep -rn "function foo\\|class Foo"` → search_symbols (definitions by name)',
  '"where is X handled?" / conceptual search → search_semantic',
  '`find . -name "*.ts"` / `ls -R` → find_files (substring or glob) or get_file_tree',
  '`grep -rn "foo("` to find usages → find_references / find_callers',
  '`cat file` to skim a file → get_file_outline, then get_symbol or read_file_range',
];

/**
 * The directive appended to prompts when the Code Index server is available.
 * Kept short: it is injected into every chat turn of such agents.
 */
export const CODE_INDEX_PREFERENCE_DIRECTIVE = [
  'Code Index is available: use it INSTEAD of grep/rg/find/search_files to explore code.',
  'First call Code Index ensure_indexed with {"path": "/projects/<project>", "repoName": "<project>"} (idempotent: indexes or syncs), then pass repoName to the other tools.',
  ...CODE_INDEX_GREP_REPLACEMENTS.map(line => `- ${line}`),
  'Only fall back to shell search when Code Index errors, the file type is not indexed, or you search outside the project. If a result says STALE, call sync first.',
  'If ensure_indexed says the folder does not exist on the Code Index server, it cannot see this workspace: use shell search for the rest of the task, do not retry.',
].join('\n');

/** Server-level `instructions` returned by the Code Index MCP at initialize. */
export const CODE_INDEX_SERVER_INSTRUCTIONS = [
  'Code Index is a pre-built index of the project source: symbols, outlines, import/call graph, embeddings and full text.',
  'It answers code-exploration questions in one call and far fewer tokens than grep/find/cat, so prefer it over shell search.',
  CODE_INDEX_PREFERENCE_DIRECTIVE,
].join('\n');

/** True when one of the given MCP tools belongs to the Code Index server. */
export function hasCodeIndexTool(
  tools: ReadonlyArray<{ serverId?: string; serverName?: string }>
): boolean {
  return tools.some(
    t => t.serverId === CODE_INDEX_SERVER_ID || t.serverName === CODE_INDEX_SERVER_NAME
  );
}
