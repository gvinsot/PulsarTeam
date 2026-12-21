// ─── Shared prompt-section builders ───────────────────────────────────────────
//
// Pure helpers shared by _buildSystemPrompt (chat text-tool protocol) and
// buildRunnerInstructions (CLI runner, no @-syntax). Only the sections that were
// verbatim/near-verbatim duplicates live here; each caller keeps its own
// protocol-specific wording, guard asymmetries, ranking, and side effects
// (URL-doc refresh, plugin MCP-id collection). See the call sites for the
// deliberate per-surface differences these helpers must NOT erase.

import { BASIC_TOOLS_CLI_INSTRUCTIONS, BASIC_TOOLS_INSTRUCTIONS } from '../../data/skills.js';
import { listingTaskText } from '../../lib/taskTrust.js';
import type { TaskPlanItem, TaskPlanStatus } from './taskPlan.js';

export const RECENT_TASKS_LIMIT = 3;
export const TASK_TEXT_MAX_CHARS = 300;

/** Recency comparator (newest first) over updatedAt → createdAt → 0. */
export function byRecency(a: any, b: any): number {
  const ta = new Date(a.updatedAt || a.createdAt || 0).getTime();
  const tb = new Date(b.updatedAt || b.createdAt || 0).getTime();
  return tb - ta;
}

/** The available-agents roster lines (status / project / current-task tags).
 * Byte-identical mapping shared by both prompt surfaces; callers decide whether
 * to render it (leader gating differs) and what header to wrap it in. */
export function agentRosterLines(agents: any[], excludeId: string): string[] {
  return agents
    .filter((a: any) => a.id !== excludeId && a.enabled !== false)
    .map((a: any) => {
      const statusTag = ` [${a.status}]`;
      const projectTag = a.project ? ` [project: ${a.project}]` : ' [no project]';
      const taskInfo = a.currentTask
        ? ` (working on: "${a.currentTask.slice(0, 60)}${a.currentTask.length > 60 ? '...' : ''}")`
        : '';
      return `- ${a.name} (${a.role})${statusTag}${projectTag}${taskInfo}: ${a.description || 'No description'}`;
    });
}

/** Reference Documents (RAG) block. `requireUrl` selects the label rule:
 *  - false (chat): a url-doc renders `name (source: url)` even when url is unset
 *    → `name (source: undefined)`.
 *  - true  (runner): only renders the source suffix when url is present.
 * Returns '' when there are no docs. */
export function ragDocsSection(docs: any[], requireUrl: boolean): string {
  if (!Array.isArray(docs) || docs.length === 0) return '';
  let out = '\n\n--- Reference Documents ---\n';
  for (const doc of docs) out += ragDocBlock(doc, requireUrl);
  return out;
}

/** The fields of a reference document the prompt renders. */
export interface RagDocLike {
  name: string;
  type?: string;
  url?: string;
  content?: string;
}

/** The text one document contributes to ragDocsSection (size accounting). */
export function ragDocBlock(doc: RagDocLike, requireUrl: boolean): string {
  const isUrl = requireUrl ? doc.type === 'url' && doc.url : doc.type === 'url';
  const label = isUrl ? `${doc.name} (source: ${doc.url})` : doc.name;
  return `\n[${label}]:\n${doc.content}\n`;
}

/** Active Plugins block from already-resolved plugins. MCP-id collection (chat
 * only) stays in the caller — this renders just the human-readable guidance.
 * `cli` selects the CLI-runner wording (see pluginInstructions).
 * Returns '' when there are no resolved plugins. */
export function pluginsSection(resolvedPlugins: PluginLike[], cli = false): string {
  if (!Array.isArray(resolvedPlugins) || resolvedPlugins.length === 0) return '';
  let out = '\n\n--- Active Plugins ---\n';
  for (const plugin of resolvedPlugins) out += pluginBlock(plugin, cli);
  return out;
}

/** The fields of a plugin the prompt renders. */
export interface PluginLike {
  id?: string;
  name: string;
  instructions?: string;
}

/** The text one plugin contributes to pluginsSection (size accounting). */
export function pluginBlock(plugin: PluginLike, cli = false): string {
  return `\n[${plugin.name}]:\n${pluginInstructions(plugin, cli)}\n`;
}

// `mcp_call (server: X; tool: Y; arguments: {…})`, the sandbox example syntax
// used throughout data/skills.ts. Arguments are flat JSON objects there.
const MCP_CALL_EXAMPLE =
  /\bmcp_call \(server: "?([^;"]+?)"?; tool: ([\w.-]+); arguments: (\{[^{}]*\})\)/g;

/**
 * Plugin instructions as a given runner should read them.
 *
 * Plugin texts are written for the sandbox runner, whose native tools are
 * read_file / edit_file / write_file / run_command and mcp_call. A CLI runner
 * (Claude Code, Codex, OpenCode…) has none of these: it uses its own file and
 * shell tools and reaches MCP servers through the Pulsar Gateway's
 * call_mcp_tool. Rendering the sandbox names there made agents look for tools
 * that do not exist. For CLI runners:
 *  - the unmodified built-in Basic Tools rules are swapped for their CLI
 *    variant (an admin-edited text is kept as written);
 *  - `mcp_call` is renamed to `call_mcp_tool`, and its example syntax is
 *    rewritten to the gateway's `{ server, tool, args }` shape.
 * MCP tool names that happen to read like sandbox tools (OneDrive's or Code
 * Index's read_file…) are left alone. The sandbox wording is never changed.
 */
export function pluginInstructions(plugin: PluginLike, cli = false): string {
  const text = plugin.instructions ?? '';
  if (!cli) return text;
  if (plugin.id === 'skill-basic-tools' && text === BASIC_TOOLS_INSTRUCTIONS) {
    return BASIC_TOOLS_CLI_INSTRUCTIONS;
  }
  return text
    .replace(
      MCP_CALL_EXAMPLE,
      (_m, server: string, tool: string, args: string) =>
        `call_mcp_tool({ server: "${server}", tool: "${tool}", args: ${args} })`
    )
    .replace(/\bnative mcp_call\b/g, 'call_mcp_tool')
    .replace(/\bmcp_call\b/g, 'call_mcp_tool');
}

/** Agent Credentials block. Returns '' when there are none. */
export function credentialsSection(credentials: Record<string, string>): string {
  const keys = Object.keys(credentials || {});
  if (keys.length === 0) return '';
  let out = '\n\n--- Agent Credentials ---\n';
  out += 'These credentials are available for use with plugins and external services.\n';
  for (const key of keys) {
    out += `- ${key}: ${credentials[key]}\n`;
  }
  return out;
}

/** Relevant Tasks block from already-ranked tasks. Ranking stays caller-side
 * (chat does semantic+recency, runner does recency-only). `overflowHint(n)`
 * builds the surface-specific "see all" instruction for n omitted tasks.
 * Returns '' when no ranked tasks. */
export function relevantTasksSection(
  rankedTasks: any[],
  totalActive: number,
  isActive: (status: string) => boolean,
  overflowHint: (overflow: number) => string
): string {
  if (!Array.isArray(rankedTasks) || rankedTasks.length === 0) return '';
  let out = `\n\n--- Relevant Tasks (${rankedTasks.length} of ${totalActive}) ---\n`;
  for (const task of rankedTasks) {
    const mark = isActive(task.status) ? '~' : '!';
    // External task text never reaches a prompt through this list (lib/taskTrust.ts).
    const text = listingTaskText(task);
    const truncated =
      text.length > TASK_TEXT_MAX_CHARS ? text.slice(0, TASK_TEXT_MAX_CHARS).trimEnd() + '…' : text;
    out += `- [${mark}] (${task.id.slice(0, 8)}) ${truncated}\n`;
  }
  const overflow = totalActive - rankedTasks.length;
  if (overflow > 0) {
    out += overflowHint(overflow);
  }
  return out;
}

const PLAN_STATUS_MARK: Record<TaskPlanStatus, string> = {
  done: '[x]',
  in_progress: '[>]',
  pending: '[ ]',
};

/** One line per plan item: `1. [x] content`. */
export function renderTaskPlan(items: TaskPlanItem[]): string {
  return items
    .map((item, index) => `${index + 1}. ${PLAN_STATUS_MARK[item.status]} ${item.content}`)
    .join('\n');
}

export const TASK_PLAN_SECTION_HEADER = '--- Current Plan (todo_write) ---';

/** The agent's plan for the task it is executing (agentManager/taskPlan.ts),
 * re-injected on every turn so it survives history pruning and compaction.
 * Without a plan, only a short hint that the tool exists. */
export function taskPlanSection(items: TaskPlanItem[], inTask: boolean): string {
  if (items.length === 0) {
    return inTask
      ? '\n\n--- Plan ---\nFor multi-step work, write your plan with the todo_write tool first and keep it updated as you go. It stays visible here across context compaction.'
      : '';
  }
  return (
    `\n\n${TASK_PLAN_SECTION_HEADER}\n` +
    'Your own plan for the current task ([x] done, [>] in progress, [ ] pending). ' +
    'It is authoritative even if earlier messages were compacted: do not redo [x] steps. ' +
    'Update it with todo_write (send the WHOLE list) whenever a step starts or finishes.\n' +
    renderTaskPlan(items)
  );
}
