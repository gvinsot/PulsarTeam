import { getBoardById } from '../database.js';
import type { Skill, SkillManager } from '../skillManager.js';
import type { MCPManager } from '../mcpManager.js';
import { CODE_INDEX_PREFERENCE_DIRECTIVE, hasCodeIndexTool } from '../codeIndexGuidance.js';
import { simplifyMcpSchema } from './helpers.js';
import { pluginsSection } from './promptSections.js';

type McpAuth = NonNullable<Parameters<MCPManager['getToolsForAgent']>[2]>;
interface SkillAgent {
  boardId?: string | null;
  skills?: string[];
  skillLoading?: 'lazy' | 'eager';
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
  return { ids, auth };
}

function servers(plugin: Skill): string[] {
  return Array.isArray(plugin.mcpServerIds) ? plugin.mcpServerIds : [];
}

export async function mcpAccess(agent: SkillAgent, catalogue?: Catalogue) {
  const { ids, auth } = await skillAccess(agent);
  const serverIds = new Set(agent.mcpServers || []);
  for (const id of ids) {
    const plugin = catalogue?.getById(id);
    if (plugin) for (const server of servers(plugin)) serverIds.add(server);
  }
  return { serverIds, auth: agent.skillLoading === 'lazy' ? auth : agent.mcpAuth || {} };
}

function availableSkills(skills: Skill[]): string {
  if (!skills.length) return '';
  const lines = skills.map(skill => {
    const text = skill.description?.trim() || skill.name || skill.id;
    const summary = text.replace(/\s+/gu, ' ');
    return `- ${skill.id} — ${summary.length > 96 ? summary.slice(0, 95) + '…' : summary}`;
  });
  return (
    "\n\n--- Available Skills ---\nCall load_skill(id) before using a skill's tools.\n" +
    lines.join('\n') +
    '\n'
  );
}

export async function skillPrompt(agent: SkillAgent, catalogue?: Catalogue) {
  const { ids, auth } = await skillAccess(agent);
  const pinned = new Set(agent.pinnedSkills);
  const full: Skill[] = [];
  const deferred: Skill[] = [];
  for (const id of ids) {
    const plugin = catalogue?.getById(id);
    if (!plugin) continue;
    if (agent.skillLoading === 'lazy' && !pinned.has(id)) deferred.push(plugin);
    else full.push(plugin);
  }
  // _syncPluginMcps mirrors plugin bindings into mcpServers. Do not rediscover
  // a deferred plugin through that mirror (including older agents without it).
  const hidden = new Set([...deferred.flatMap(servers), ...(agent.pluginMcpServers || [])]);
  const serverIds = new Set(full.flatMap(servers));
  for (const id of agent.mcpServers || []) {
    if (agent.skillLoading !== 'lazy' || !hidden.has(id)) serverIds.add(id);
  }
  return {
    instructions: pluginsSection(full) + availableSkills(deferred),
    serverIds: [...serverIds],
    auth,
    directAccess:
      agent.skillLoading === 'lazy'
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
  const { tools: mcpTools, unavailable: mcpUnavailable } = await manager.getToolsForAgent(
    serverIds,
    agentId,
    auth
  );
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
  const { ids, auth } = await skillAccess(agent);
  const plugin = ids.has(id) ? catalogue?.getById(id) : null;
  if (!plugin) throw new Error('Skill is not available to this agent.');
  const tools = await mcpSection(manager, servers(plugin), agentId, auth, cli);
  // Keep only identifiers. History contains the result, never promote it into
  // the system prompt or cache an account-specific MCP inventory on the agent.
  if (agent.loadedSkills?.taskId !== taskId) agent.loadedSkills = { taskId, ids: [] };
  if (!agent.loadedSkills.ids.includes(id)) agent.loadedSkills.ids.push(id);
  return pluginsSection([plugin]) + tools;
}
