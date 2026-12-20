import { getBoardById } from '../database.js';
import type { Skill, SkillManager } from '../skillManager.js';
import type { MCPManager } from '../mcpManager.js';
import { CODE_INDEX_PREFERENCE_DIRECTIVE, hasCodeIndexTool } from '../codeIndexGuidance.js';
import { simplifyMcpSchema } from './helpers.js';
import { pluginsSection } from './promptSections.js';
import { resolveExecutingTaskId } from './taskPlan.js';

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
  const lazy = (agent.skillLoading ?? board?.skillLoading) === 'lazy';
  return { ids, auth, lazy };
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

function availableSkills(skills: Skill[], loaded: string[] = []): string {
  if (!skills.length) return '';
  const lines = skills.map(skill => {
    const text = skill.description?.trim() || skill.name || skill.id;
    const summary = text.replace(/\s+/gu, ' ');
    const hint = loaded.includes(skill.id) ? ' (loaded earlier, reload if needed)' : '';
    return `- ${skill.id} — ${summary.length > 96 ? summary.slice(0, 95) + '…' : summary}${hint}`;
  });
  return (
    "\n\n--- Available Skills ---\nCall load_skill(id) before using a skill's tools.\n" +
    lines.join('\n') +
    '\n'
  );
}

export async function skillPrompt(agent: SkillAgent, catalogue?: Catalogue) {
  const { ids, auth, lazy } = await skillAccess(agent);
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
    instructions: pluginsSection(full),
    catalogue: availableSkills(deferred, loaded),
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

function renderMcpSection(
  {
    tools: mcpTools,
    unavailable: mcpUnavailable,
  }: Awaited<ReturnType<Discovery['getToolsForAgent']>>,
  cli: boolean
) {
  let out = '';
  if (mcpTools.length > 0) {
    out += '\n\n--- MCP Tools ---\n';
    if (cli) out += 'Use call_mcp_tool({ server, tool, args }) with actual argument values.\n\n';
    else {
      out += 'These are not shell commands. Invoke them with the native mcp_call tool.\n';
      out +=
        'IMPORTANT: Replace <type> placeholders with ACTUAL values. Do NOT copy the type descriptions.\n';
      out += 'Pass server, tool, and arguments as JSON fields to mcp_call.\n\n';
    }
    for (const t of mcpTools) {
      const schema = simplifyMcpSchema(t.inputSchema);
      out += `${t.serverName}.${t.name}(${schema}) - ${t.description || ''}\n`;
    }
    if (hasCodeIndexTool(mcpTools)) {
      out += `\n--- Code Search ---\n${CODE_INDEX_PREFERENCE_DIRECTIVE}\n`;
    }
  }
  if (mcpUnavailable.length > 0) {
    out += '\n\n--- MCP Servers Unavailable ---\n';
    out += 'The following MCP servers are configured but currently NOT connected.\n';
    out += 'Do NOT attempt to call tools on these servers — they will fail.\n';
    out +=
      'If the user asks you to use these tools, inform them that the MCP server is disconnected.\n\n';
    for (const u of mcpUnavailable) {
      out += `- ${u.serverName}: ${u.reason}\n`;
    }
  }
  return out;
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
  return pluginsSection([plugin]) + tools;
}

function rememberSkill(agent: SkillAgent, taskId: string | null, id: string) {
  if (agent.loadedSkills?.taskId !== taskId) agent.loadedSkills = { taskId, ids: [] };
  if (!agent.loadedSkills.ids.includes(id)) agent.loadedSkills.ids.push(id);
}

/** Run only after authorization. Include the skill alongside the first direct
 * result so the model need not ask for it. Never replay a side-effecting call,
 * and never let failed discovery mask a successful action or its original error. */
export async function autoLoadForServer(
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
  // Loaded state is per skill. Include its other bindings too, or the next
  // server of the same skill would silently skip discovery. Put the requested
  // server first and deduplicate bindings shared by several assigned skills.
  const ids = [...new Set([serverId, ...missing.flatMap(servers)])];
  const instructions = pluginsSection(missing);
  try {
    const inventory = await manager.getToolsForAgent(ids, agentId, access.auth);
    const signatures = renderMcpSection(inventory, cli);
    // A disconnected server produces an unavailable notice, not an exception.
    // Retry incomplete inventories without reloading unrelated complete skills.
    const discovered = new Set(inventory.tools.map(tool => tool.serverId));
    for (const plugin of missing) {
      if (servers(plugin).every(id => discovered.has(id))) rememberSkill(agent, taskId, plugin.id);
    }
    return signatures + instructions;
  } catch {
    return instructions;
  }
}
