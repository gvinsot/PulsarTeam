import { getBoardById } from '../database.js';
import type { Skill, SkillManager } from '../skillManager.js';
import type { MCPManager } from '../mcpManager.js';
import { CODE_INDEX_PREFERENCE_DIRECTIVE, hasCodeIndexTool } from '../codeIndexGuidance.js';
import { simplifyMcpSchema } from './helpers.js';
import { pluginBlock, pluginsSection } from './promptSections.js';
import { estimateTokens, promptItem, type PromptSectionItem } from './promptBreakdown.js';
import { resolveExecutingTaskId } from './taskPlan.js';

/** Mode used when neither the agent nor its board chooses one. */
export const DEFAULT_SKILL_LOADING = 'lazy' as const;

type McpAuth = NonNullable<Parameters<MCPManager['getToolsForAgent']>[2]>;
interface SkillAgent {
  id: string;
  boardId?: string | null;
  skills?: string[];
  skillLoading?: 'lazy' | 'eager' | null;
  pinnedSkills?: string[];
  mcpAuth?: McpAuth;
  mcpServers?: string[];
  pluginMcpServers?: string[];
  loadedSkills?: { taskId: string | null; ids: string[] };
}

type Catalogue = Pick<SkillManager, 'getById'>;
type Discovery = Pick<MCPManager, 'getToolsForAgent'>;

/** Assignments are checked afresh on each tool call. Neither a pin nor a previous
 * load grants access. Only the agent's own board can contribute credentials. */
async function skillAccess(agent: SkillAgent) {
  const board = agent.boardId ? await getBoardById(agent.boardId).catch(() => null) : null;
  const ids = new Set<string>(Array.isArray(agent.skills) ? agent.skills : []);
  if (Array.isArray(board?.plugins)) for (const id of board.plugins) ids.add(id);
  const auth: McpAuth = { ...board?.mcp_auth, ...agent.mcpAuth };
  // Lazy is the default: a full plugin + MCP signature dump costs every request
  // thousands of tokens (see DEFAULT_SKILL_LOADING). Eager is an explicit opt-in.
  const lazy = (agent.skillLoading ?? board?.skillLoading ?? DEFAULT_SKILL_LOADING) === 'lazy';
  const boardIds = new Set<string>(Array.isArray(board?.plugins) ? board.plugins : []);
  return { ids, auth, lazy, boardIds };
}

export async function usesLazySkills(agent: SkillAgent) {
  if (agent.skillLoading != null) return agent.skillLoading === 'lazy';
  return (await skillAccess(agent)).lazy;
}

function isPinned(agent: SkillAgent, plugin: Skill) {
  return plugin.pinned || agent.pinnedSkills?.includes(plugin.id);
}

function servers(plugin: Skill): string[] {
  return Array.isArray(plugin.mcpServerIds) ? plugin.mcpServerIds : [];
}

export async function mcpAccess(agent: SkillAgent, catalogue?: Catalogue) {
  const { ids, auth, lazy } = await skillAccess(agent);
  const serverIds = new Set(agent.mcpServers || []);
  const deferred: Skill[] = [];
  for (const id of ids) {
    const plugin = catalogue?.getById(id);
    if (!plugin) continue;
    for (const server of servers(plugin)) serverIds.add(server);
    if (lazy && !isPinned(agent, plugin)) deferred.push(plugin);
  }
  return { serverIds, deferred, auth: lazy ? auth : agent.mcpAuth || {} };
}

/** One catalogue line. It depends only on the skill definition, never on what
 * was loaded during the task, so the catalogue stays in the cached prefix. */
function availableSkillLine(skill: Skill): string {
  const text = skill.description?.trim() || skill.name || skill.id;
  const summary = text.replace(/\s+/gu, ' ');
  return `- ${skill.id} — ${summary.length > 96 ? summary.slice(0, 95) + '…' : summary}`;
}

function availableSkills(skills: Skill[]): string {
  if (!skills.length) return '';
  const lines = skills.map(availableSkillLine);
  return (
    "\n\n--- Available Skills ---\nCall load_skill(id) before using a skill's tools.\n" +
    lines.join('\n') +
    '\n'
  );
}

/** Per-turn line naming the deferred skills already loaded in this task, kept
 * out of the catalogue so a load does not invalidate the prompt cache. */
function loadedSkillsHint(skills: Skill[], loaded: string[]): string {
  const ids = skills.filter(skill => loaded.includes(skill.id)).map(skill => skill.id);
  if (!ids.length) return '';
  return `\n\nSkills already loaded in this task: ${ids.join(', ')} (reload with load_skill if needed).`;
}

/** `cli` renders plugin instructions for a CLI runner (promptSections.ts
 * pluginInstructions); the sandbox wording is the default. */
export async function skillPrompt(agent: SkillAgent, catalogue?: Catalogue, cli = false) {
  const { ids, auth, lazy, boardIds } = await skillAccess(agent);
  const agentIds = new Set(agent.skills || []);
  // Where an assigned plugin comes from, for the prompt size breakdown.
  const origin = (id: string) =>
    [agentIds.has(id) && 'agent', boardIds.has(id) && 'board'].filter(Boolean).join('+');
  const full: Skill[] = [];
  const deferred: Skill[] = [];
  for (const id of ids) {
    const plugin = catalogue?.getById(id);
    if (!plugin) continue;
    if (lazy && !isPinned(agent, plugin)) deferred.push(plugin);
    else full.push(plugin);
  }
  // _syncPluginMcps mirrors plugin bindings into mcpServers. Do not rediscover
  // a deferred plugin through that mirror (including older agents without it).
  const hidden = new Set([...deferred.flatMap(servers), ...(agent.pluginMcpServers || [])]);
  const serverIds = new Set(full.flatMap(servers));
  for (const id of agent.mcpServers || []) {
    if (!lazy || !hidden.has(id)) serverIds.add(id);
  }
  // The prompt is built before proactive compaction and before chat clears
  // stale task state. Only label loads belonging to this conversation/task.
  const loaded =
    deferred.length &&
    agent.loadedSkills &&
    agent.loadedSkills.taskId === (await resolveExecutingTaskId(agent.id))
      ? agent.loadedSkills.ids
      : [];
  return {
    lazy,
    instructions: pluginsSection(full, cli),
    /** Stable across turns: belongs before the prompt-cache boundary. */
    catalogue: availableSkills(deferred),
    /** Changes as skills are loaded during a task: belongs after the boundary. */
    loadedHint: loadedSkillsHint(deferred, loaded || []),
    /** Size of each part of `instructions` / `catalogue` (promptBreakdown.ts). */
    pluginItems: full.map(p => promptItem(p.name, pluginBlock(p, cli), origin(p.id))),
    catalogueItems: deferred.map(p =>
      promptItem(p.name || p.id, `${availableSkillLine(p)}\n`, origin(p.id))
    ),
    serverIds: [...serverIds],
    auth,
    directAccess: lazy
      ? full.some(p => p.id === 'skill-agents-direct-access')
      : ids.has('skill-agents-direct-access'),
    count: ids.size,
    resolved: full.length + deferred.length,
  };
}

export async function mcpSection(
  manager: Discovery | undefined,
  serverIds: string[],
  agentId: string,
  auth: McpAuth,
  cli = false
) {
  if (!serverIds.length || !manager) return '';
  return renderMcpSection(await manager.getToolsForAgent(serverIds, agentId, auth), cli);
}

/** The MCP part of a prompt, split for size accounting (promptBreakdown.ts). */
export interface McpSectionParts {
  /** `--- MCP Tools ---` header + one signature line per tool. */
  tools: string;
  /** One item per MCP server: the size of its signature lines. */
  serverItems: PromptSectionItem[];
  /** Code Index guidance, when that server is among the tools. */
  codeSearch: string;
  /** `--- MCP Servers Unavailable ---` block. */
  unavailable: string;
}

const NO_MCP: McpSectionParts = { tools: '', serverItems: [], codeSearch: '', unavailable: '' };

/** The MCP block of a prompt, in parts, plus per-server sizes. */
export async function mcpSectionParts(
  manager: Discovery | undefined,
  serverIds: string[],
  agentId: string,
  auth: McpAuth,
  cli = false
): Promise<McpSectionParts> {
  if (!serverIds.length || !manager) return NO_MCP;
  return renderMcpSectionParts(await manager.getToolsForAgent(serverIds, agentId, auth), cli);
}

function renderMcpSection(
  inventory: Awaited<ReturnType<Discovery['getToolsForAgent']>>,
  cli: boolean
): string {
  const parts = renderMcpSectionParts(inventory, cli);
  return parts.tools + parts.codeSearch + parts.unavailable;
}

function renderMcpSectionParts(
  {
    tools: mcpTools,
    unavailable: mcpUnavailable,
  }: Awaited<ReturnType<Discovery['getToolsForAgent']>>,
  cli: boolean
): McpSectionParts {
  let tools = '';
  let codeSearch = '';
  const perServer = new Map<string, { chars: number; count: number }>();
  if (mcpTools.length > 0) {
    tools += '\n\n--- MCP Tools ---\n';
    if (cli) tools += 'Use call_mcp_tool({ server, tool, args }) with actual argument values.\n\n';
    else {
      tools += 'These are not shell commands. Invoke them with the native mcp_call tool.\n';
      tools +=
        'IMPORTANT: Replace <type> placeholders with ACTUAL values. Do NOT copy the type descriptions.\n';
      tools += 'Pass server, tool, and arguments as JSON fields to mcp_call.\n\n';
    }
    for (const t of mcpTools) {
      const schema = simplifyMcpSchema(t.inputSchema);
      const line = `${t.serverName}.${t.name}(${schema}) - ${t.description || ''}\n`;
      tools += line;
      const entry = perServer.get(t.serverName) || { chars: 0, count: 0 };
      entry.chars += line.length;
      entry.count += 1;
      perServer.set(t.serverName, entry);
    }
    if (hasCodeIndexTool(mcpTools)) {
      codeSearch = `\n--- Code Search ---\n${CODE_INDEX_PREFERENCE_DIRECTIVE}\n`;
    }
  }
  let unavailable = '';
  if (mcpUnavailable.length > 0) {
    unavailable += '\n\n--- MCP Servers Unavailable ---\n';
    unavailable += 'The following MCP servers are configured but currently NOT connected.\n';
    unavailable += 'Do NOT attempt to call tools on these servers — they will fail.\n';
    unavailable +=
      'If the user asks you to use these tools, inform them that the MCP server is disconnected.\n\n';
    for (const u of mcpUnavailable) {
      unavailable += `- ${u.serverName}: ${u.reason}\n`;
    }
  }
  const serverItems = [...perServer].map(([name, entry]) => ({
    name,
    chars: entry.chars,
    tokens: estimateTokens(entry.chars),
    detail: `${entry.count} tool${entry.count > 1 ? 's' : ''}`,
  }));
  return { tools, serverItems, codeSearch, unavailable };
}

export async function loadSkill(
  agent: SkillAgent,
  agentId: string,
  id: string,
  catalogue: Catalogue | undefined,
  manager: Discovery | undefined,
  taskId: string | null,
  cli = false
): Promise<string> {
  const { ids, auth, lazy } = await skillAccess(agent);
  if (!lazy) throw new Error('Skill loading is unavailable.');
  const plugin = ids.has(id) ? catalogue?.getById(id) : null;
  if (!plugin) throw new Error('Skill is not available to this agent.');
  const tools = await mcpSection(manager, servers(plugin), agentId, auth, cli);
  // Keep only identifiers. History contains the result, never promote it into
  // the system prompt or cache an account-specific MCP inventory on the agent.
  rememberSkill(agent, taskId, id);
  return pluginsSection([plugin], cli) + tools;
}

function rememberSkill(agent: SkillAgent, taskId: string | null, id: string) {
  if (agent.loadedSkills?.taskId !== taskId) agent.loadedSkills = { taskId, ids: [] };
  if (!agent.loadedSkills.ids.includes(id)) agent.loadedSkills.ids.push(id);
}

/** Run only after authorization. A deferred skill's tools are never executed
 * before its instructions were delivered in this task: they may hold consent
 * or safety rules (confirm before deleting, sending, paying…), which must be
 * read BEFORE the first action, not attached to its result. Returns '' when
 * the call may proceed, otherwise the skill text to return INSTEAD of running
 * the call; the agent then repeats the call itself if it complies. The skill
 * counts as loaded once its instructions were delivered, even when signature
 * discovery fails, so a broken inventory can never block the server for good. */
export async function gateDeferredSkill(
  agent: SkillAgent,
  agentId: string,
  serverId: string,
  access: Awaited<ReturnType<typeof mcpAccess>>,
  manager: Discovery,
  cli = false
): Promise<string> {
  const matching = access.deferred.filter(plugin => servers(plugin).includes(serverId));
  if (!matching.length) return '';
  const taskId = await resolveExecutingTaskId(agentId).catch(() => null);
  const loaded = agent.loadedSkills?.taskId === taskId ? agent.loadedSkills.ids : [];
  const missing = matching.filter(plugin => !loaded.includes(plugin.id));
  if (!missing.length) return '';
  // Include the skill's other bindings too, or the next server of the same
  // skill would come without signatures. Requested server first, deduplicated.
  const ids = [...new Set([serverId, ...missing.flatMap(servers)])];
  let signatures = '';
  try {
    signatures = renderMcpSection(await manager.getToolsForAgent(ids, agentId, access.auth), cli);
  } catch {
    /* instructions alone are enough to proceed safely */
  }
  for (const plugin of missing) rememberSkill(agent, taskId, plugin.id);
  const names = missing.map(plugin => `"${plugin.id}"`).join(', ');
  return (
    `Skill ${names} was not loaded, so this call was NOT executed. ` +
    `Read the skill below, then repeat the call if it complies with its rules ` +
    `(next time, call load_skill first).` +
    pluginsSection(missing, cli) +
    signatures
  );
}
