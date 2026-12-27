import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { createMcpHttpHandler } from './mcpHttpHandler.js';
import { applyTaskUpdate, taskUpdateSummary } from './swarmApiMcp.js';
import { BUILTIN_MCP_SERVERS } from '../data/mcpServers.js';
import {
  gateDeferredSkill,
  loadSkill,
  mcpAccess,
  usesLazySkills,
} from './agentManager/skillLoading.js';
import { resolveExecutingTaskId } from './agentManager/taskPlan.js';
import { resolveAgentCurrentTask } from './agentManager/currentTask.js';
import { jsonOk, jsonError, taskMutationSharedShape } from './mcpResponses.js';
import { confinedTaskId, isAgentConfined } from './security/externalRunProfile.js';
import { readAnswerFile, removeAnswerFile, submitLlmAnswer } from './llmAnswers.js';
import { errorMessage } from '../lib/errors.js';
import { CODE_INDEX_PREFERENCE_DIRECTIVE, hasCodeIndexTool } from './codeIndexGuidance.js';
import type { AgentMcpTool, UnavailableMcpServer } from './mcpManager.js';
import { simplifyMcpSchema } from './agentManager/helpers.js';

/**
 * Pulsar Gateway MCP — the SINGLE MCP server injected into every CLI runner
 * agent (claude-code / codex / opencode / openclaw / hermes). It replaces the
 * old per-plugin static MCP wiring with two always-on capabilities:
 *
 *  1. Task control that is ALWAYS available regardless of attached plugins:
 *     - update_task — move the agent's current task between board columns
 *       (auto-resolves the active task) AND/OR mark it finished (summary
 *       comment + linked commits).
 *
 *  2. A dynamic plugin layer. Plugins / MCP servers can be attached to the
 *     agent OR to the board at any time, so instead of freezing a tool list at
 *     spawn we expose:
 *     - list_mcps      — enumerate the MCP servers currently available to this
 *       agent (agent plugins ∪ board plugins ∪ direct agent MCPs ∪ Swarm API),
 *       with signatures and full input schemas available on demand.
 *     - call_mcp_tool  — invoke a tool on one of those servers. Auth + routing
 *       (per-agent API keys, internal JWT, X-Agent-Id / X-Board-Id board OAuth)
 *       is delegated to mcpManager.callToolByNameForAgent — the same audited
 *       path the native chat agent uses.
 *
 * `callerAgentId` / `callerBoardId` come from the X-Agent-Id / X-Board-Id
 * headers that mcpManager.getClaudeMcpConfigForAgent writes into the runner's
 * native MCP config at spawn (the gateway is declared agentContext:true in
 * INTERNAL_MCP_SERVERS so those headers always flow).
 */

/** Refusal for MCP access inside the external-task security profile. */
const CONFINED_MCP_MESSAGE =
  'MCP servers are disabled while you work on an external task (restricted security profile). Only update_task is available.';

/** The gateway's own server id — never list/proxy itself. */
const GATEWAY_SERVER_ID = 'mcp-pulsar-gateway';
/** Always-available swarm management server (list_agents, add_task, …). */
const SWARM_API_SERVER_ID = 'mcp-swarm-api';

/**
 * Resolve the set of MCP server ids this agent may use, mirroring the native
 * chat dispatch gate (agentManager/tools/handlers.ts): agent plugins ∪ board
 * plugins ∪ direct agent.mcpServers, plus the always-on Swarm API server. The
 * gateway itself is excluded.
 */
async function resolveAvailableServerIds(skillManager: any, agent: any, boardId: string | null) {
  const access = await mcpAccess(
    // A caller-supplied fallback board must not become the source of a
    // board-less agent's mode or credentials.
    agent.boardId || !boardId || agent.skillLoading === 'lazy'
      ? agent
      : { ...agent, boardId, skillLoading: 'eager' },
    skillManager
  );
  const ids = new Set([SWARM_API_SERVER_ID, ...access.serverIds]);
  ids.delete(GATEWAY_SERVER_ID);
  return { ...access, allowedIds: ids };
}

/** One server entry of the list_mcps result. */
export interface ListedMcpServer {
  server: string;
  server_id: string;
  tools: Array<{ name: string; description: string; input_schema: unknown }>;
}

/** The part of McpManager listMcpServersForAgent needs. */
export interface AgentToolSource {
  getToolsForAgent(
    mcpServerIds: string[],
    agentId: string | null,
    agentMcpAuth: Record<string, { apiKey?: string } | undefined>
  ): Promise<{ tools: AgentMcpTool[]; unavailable: UnavailableMcpServer[] }>;
}

/** The part of SkillManager resolveAvailableServerIds needs. */
export interface PluginSource {
  getById(id: string): unknown;
}

/** The agent fields that decide which MCP servers it may use. */
export interface McpScopedAgent {
  skills?: string[];
  boardId?: string | null;
  mcpServers?: string[];
  mcpAuth?: Record<string, { apiKey?: string } | undefined>;
  skillLoading?: 'lazy' | 'eager' | null;
}

/**
 * The servers and tools list_mcps reports to an agent, grouped by server, plus
 * the raw tool list and unavailable servers. Shared with the Prompt Inspector,
 * which measures what this costs per server.
 */
export async function listMcpServersForAgent(
  mcpManager: AgentToolSource,
  skillManager: PluginSource,
  agent: McpScopedAgent,
  agentId: string,
  boardId: string | null
): Promise<{
  mcps: ListedMcpServer[];
  tools: AgentMcpTool[];
  unavailable: UnavailableMcpServer[];
}> {
  const { allowedIds, auth } = await resolveAvailableServerIds(skillManager, agent, boardId);
  const { tools, unavailable } = await mcpManager.getToolsForAgent([...allowedIds], agentId, auth);

  const byServer = new Map<string, ListedMcpServer>();
  for (const t of tools) {
    let entry = byServer.get(t.serverId);
    if (!entry) {
      entry = { server: t.serverName, server_id: t.serverId, tools: [] };
      byServer.set(t.serverId, entry);
    }
    entry.tools.push({
      name: t.name,
      description: t.description || '',
      input_schema: t.inputSchema || {},
    });
  }
  return { mcps: [...byServer.values()], tools, unavailable };
}

/** Longest tool description list_mcps shows in its overview. */
const LISTED_DESCRIPTION_MAX = 160;

/** First sentence of a tool description, capped for the list_mcps overview. */
function shortDescription(text: string): string {
  const flat = text.replace(/\s+/gu, ' ').trim();
  const sentence = /^.*?[.!?](?=\s|$)/u.exec(flat)?.[0] ?? flat;
  return sentence.length > LISTED_DESCRIPTION_MAX
    ? sentence.slice(0, LISTED_DESCRIPTION_MAX - 1) + '…'
    : sentence;
}

/** One overview line per tool: `name({"arg":"<type, required>"}) - summary`. */
export function toolSignature(tool: ListedMcpServer['tools'][number]): string {
  return `${tool.name}(${simplifyMcpSchema(tool.input_schema)}) - ${shortDescription(tool.description)}`;
}

/** Share the entire default response with Prompt Inspector, including guidance. */
export function mcpOverview(
  { mcps, tools, unavailable }: Awaited<ReturnType<typeof listMcpServersForAgent>>,
  signatures = false
) {
  return {
    count: mcps.length,
    mcps: mcps.map(entry => ({
      ...entry,
      tools: entry.tools.map(tool => (signatures ? toolSignature(tool) : tool.name)),
    })),
    ...(hasCodeIndexTool(tools) ? { code_search: CODE_INDEX_PREFERENCE_DIRECTIVE } : {}),
    unavailable: unavailable.map(u => ({
      server: u.serverName,
      server_id: u.serverId,
      status: u.status,
      reason: u.reason,
    })),
    hint: 'Use list_mcps({ server, tool }) for one schema, list_mcps({ server }) for all on that server, or list_mcps({ signatures: true }) for signatures. Invoke with call_mcp_tool({ server, tool, args }).',
  };
}

/** Only select from the caller's authorized inventory. Tool names are case-sensitive. */
function mcpServerDetail(mcps: ListedMcpServer[], server: string, tool?: string) {
  const wanted = server.trim().toLowerCase();
  const entry = mcps.find(
    m => m.server.toLowerCase() === wanted || m.server_id.toLowerCase() === wanted
  );
  if (!entry)
    return jsonError(
      `MCP server "${server}" is not available to you. Call list_mcps to see available servers.`
    );
  const tools = tool ? entry.tools.filter(t => t.name === tool) : entry.tools;
  if (!tools.length)
    return jsonError(
      `Unknown tool "${tool}" on "${entry.server}". Call list_mcps to see available tools.`
    );
  return jsonOk({
    count: 1,
    mcps: [{ ...entry, tools }],
    ...(hasCodeIndexTool([{ serverId: entry.server_id, serverName: entry.server }])
      ? { code_search: CODE_INDEX_PREFERENCE_DIRECTIVE }
      : {}),
    unavailable: [],
    hint: 'Invoke with call_mcp_tool({ server, tool, args }).',
  });
}

/**
 * Resolve the agent's current task id — the same resolution as
 * recordTaskCompletion (agentManager/currentTask.ts): its live run first, then
 * a single unambiguous assignment. Returns null when unknown or ambiguous.
 */
async function resolveCurrentTaskId(agentManager: any, agentId: string): Promise<string | null> {
  const current = await resolveAgentCurrentTask(agentManager, agentId);
  return current ? current.id : null;
}

/** Resolve a server name or id to a known server id without auto-registering it. */
function resolveServerId(mcpManager: any, nameOrId: string): string | null {
  const wanted = String(nameOrId || '').toLowerCase();
  for (const s of mcpManager.servers.values()) {
    if (s.name && s.name.toLowerCase() === wanted) return s.id;
    if (s.id && s.id.toLowerCase() === wanted) return s.id;
  }
  // Fallback to the static builtin catalog for servers not yet registered in
  // the live server map (matches mcpManager.findBuiltinMcpServer semantics).
  const builtin = BUILTIN_MCP_SERVERS.find(
    b => b.id.toLowerCase() === wanted || b.name.toLowerCase() === wanted
  );
  return builtin ? builtin.id : null;
}

export function createPulsarGatewayMcpServer(
  agentManager: any,
  mcpManager: any,
  skillManager: any,
  callerAgentId: string | null = null,
  callerBoardId: string | null = null,
  lazy = callerAgentId && agentManager.agents.get(callerAgentId)?.skillLoading === 'lazy'
) {
  const server = new McpServer({ name: 'Pulsar Gateway', version: '1.0.0' });

  // ── update_task ──────────────────────────────────────────────────────────
  // The single task control tool for CLI runner agents. Moves YOUR current task
  // between board columns and/or marks it finished (summary comment + linked
  // commits). The task is auto-detected from your active assignment, so task_id
  // is optional.
  server.tool(
    'update_task',
    'Move or finish your current task. Commit and push changes first, then pass the next column as status and a summary as comment. Also edits task dependencies.',
    {
      ...taskMutationSharedShape,
      task_id: z
        .string()
        .optional()
        .describe('Optional — target a specific task instead of your auto-detected current one.'),
    },
    async ({
      status,
      comment,
      commits,
      done,
      repo_full_name,
      repo_provider,
      storage_path,
      storage_provider,
      set_dependencies,
      remove_dependencies,
      task_id,
    }) => {
      if (!callerAgentId) {
        return jsonError('No agent context. update_task is only available to CLI runner agents.');
      }
      let resolvedTaskId = (task_id || '').trim();
      // Inside the external-task profile the agent may only touch that task —
      // judged from the DB as well, since this replica's agent copy may be stale.
      const confinedTo = await confinedTaskId(
        agentManager.agents.get(callerAgentId) || { id: callerAgentId }
      );
      if (confinedTo) {
        if (resolvedTaskId && !confinedTo.startsWith(resolvedTaskId)) {
          return jsonError(
            'Only the external task being worked on can be updated (restricted security profile).'
          );
        }
        // Dependencies reach other tasks of the board, and removing one would
        // lift a hold somebody put on this task.
        if (set_dependencies?.length || remove_dependencies?.length) {
          return jsonError(
            'Dependencies cannot be changed while working on an external task (restricted security profile).'
          );
        }
        resolvedTaskId = confinedTo;
      }
      if (!resolvedTaskId) {
        const current = await resolveCurrentTaskId(agentManager, callerAgentId);
        if (!current) {
          return jsonError(
            'Could not tell which task to update (no task running for you, and not exactly one active task assigned to you). Pass task_id explicitly.'
          );
        }
        resolvedTaskId = current;
      }

      const r = await applyTaskUpdate(
        agentManager,
        {
          agent_id: callerAgentId,
          task_id: resolvedTaskId,
          status,
          comment,
          commits,
          done,
          repo_full_name,
          repo_provider,
          storage_path,
          storage_provider,
          set_dependencies,
          remove_dependencies,
        },
        { callerAgentId }
      );
      if (r.ok) {
        return jsonOk({
          success: true,
          completed: Boolean(r.completed),
          task: taskUpdateSummary(r.task),
        });
      } else {
        return jsonError(r.error || 'Failed to update task.');
      }
    }
  );

  if (callerAgentId && lazy) {
    server.tool(
      'load_skill',
      'Load an assigned skill and its MCP tools from Available Skills.',
      { id: z.string().trim().min(1) },
      async ({ id }) => {
        const agent = agentManager.agents.get(callerAgentId);
        if (!agent) return jsonError('Skill loading is unavailable.');
        if (await isAgentConfined(agent)) return jsonError(CONFINED_MCP_MESSAGE);
        try {
          const taskId = await resolveExecutingTaskId(callerAgentId);
          const text = await loadSkill(
            agent,
            callerAgentId,
            id,
            skillManager,
            mcpManager,
            taskId,
            true
          );
          return { content: [{ type: 'text', text }] };
        } catch (err) {
          return jsonError(errorMessage(err));
        }
      }
    );
  }

  // ── list_mcps ─────────────────────────────────────────────────────────────
  server.tool(
    'list_mcps',
    lazy
      ? 'List additional servers and tool names. Use load_skill for assigned skills.'
      : 'List available MCP servers and tool names. Pass server and tool for the exact arguments.',
    {
      server: z
        .string()
        .optional()
        .describe('Server name or id for full descriptions and JSON input schemas.'),
      tool: z.string().trim().min(1).optional().describe('With server, return only this tool.'),
      signatures: z
        .boolean()
        .optional()
        .describe('Without server, include arguments and short descriptions.'),
    },
    async ({ server: serverFilter, tool, signatures }) => {
      if (!callerAgentId) {
        return jsonError('No agent context. list_mcps is only available to CLI runner agents.');
      }
      const agent = agentManager.agents.get(callerAgentId);
      if (!agent) return jsonError(`Agent not found: ${callerAgentId}`);
      if (await isAgentConfined(agent)) {
        return jsonOk({ count: 0, mcps: [], unavailable: [], hint: CONFINED_MCP_MESSAGE });
      }

      if (tool && !serverFilter?.trim()) return jsonError('Pass server with tool.');
      const inventory = await listMcpServersForAgent(
        mcpManager,
        skillManager,
        agent,
        callerAgentId,
        callerBoardId
      );
      return serverFilter?.trim()
        ? mcpServerDetail(inventory.mcps, serverFilter, tool)
        : jsonOk(mcpOverview(inventory, signatures));
    }
  );

  // ── submit_answer ─────────────────────────────────────────────────────────
  // Delivers the answer to a request received through the OpenAI-compatible
  // API (llmCompletion.runTerminalCompletion). The call is the answer AND the
  // "done" signal; the request's prompt names the id.
  server.tool(
    'submit_answer',
    'Deliver your final answer to an API request. Only call it when a request tells you to, with the request_id it gives. Write the answer to a file of your workspace first, then pass that file: its content is returned verbatim to the caller.',
    {
      request_id: z.string().describe('The request id given in the request.'),
      file_path: z
        .string()
        .describe(
          'A file of your workspace holding exactly your final answer and nothing else (relative to your working directory, or absolute).'
        ),
    },
    async ({ request_id, file_path }) => {
      if (!callerAgentId) {
        return jsonError('No agent context. submit_answer is only available to CLI runner agents.');
      }
      // Read through the runner, under the agent's UID, without the answer
      // going through the model again. Failures go back to the agent, which
      // can fix the file and retry.
      const id = request_id.trim();
      let content: string;
      try {
        content = await readAnswerFile(agentManager.executionManager, callerAgentId, file_path);
      } catch (err) {
        return jsonError(
          `Could not read the answer: ${errorMessage(err) || 'unknown error'}. Fix it and call submit_answer again.`
        );
      }
      if (!content.trim()) {
        return jsonError(
          `${file_path} is empty. Write your answer to it and call submit_answer again.`
        );
      }
      const outcome = submitLlmAnswer(id, callerAgentId, content);
      if (outcome === 'accepted') {
        removeAnswerFile(agentManager.executionManager, callerAgentId, id);
        return jsonOk({
          success: true,
          hint: 'Answer delivered. Reply briefly that you are done.',
        });
      }
      return jsonError(
        outcome === 'not_yours'
          ? 'This request was not sent to you.'
          : 'No API request is waiting under this id (already answered, cancelled or timed out).'
      );
    }
  );

  // ── call_mcp_tool ─────────────────────────────────────────────────────────
  server.tool(
    'call_mcp_tool',
    lazy
      ? 'Invoke a tool described by load_skill, pinned instructions or list_mcps.'
      : 'Invoke a listed MCP tool. Use list_mcps({ server, tool }) for its argument schema.',
    {
      server: z.string().describe('MCP server name (or id) exactly as returned by list_mcps.'),
      tool: z.string().describe('Tool name on that server, as returned by list_mcps.'),
      args: z
        .record(z.string(), z.any())
        .optional()
        .describe("Arguments object matching the tool's input schema."),
    },
    async ({ server: serverName, tool: toolName, args }) => {
      if (!callerAgentId) {
        return jsonError('No agent context. call_mcp_tool is only available to CLI runner agents.');
      }
      const agent = agentManager.agents.get(callerAgentId);
      if (!agent) return jsonError(`Agent not found: ${callerAgentId}`);
      if (await isAgentConfined(agent)) return jsonError(CONFINED_MCP_MESSAGE);

      const resolvedId = resolveServerId(mcpManager, serverName);
      const access = await resolveAvailableServerIds(skillManager, agent, callerBoardId);
      const { allowedIds, auth } = access;
      if (!resolvedId || !allowedIds.has(resolvedId)) {
        return jsonError(
          `MCP server "${serverName}" is not available to you. Call list_mcps to see what you can use.`
        );
      }

      // A deferred skill is delivered instead of running its first call
      // (skillLoading.ts gateDeferredSkill): its rules must precede any action.
      const skillText = await gateDeferredSkill(
        agent,
        callerAgentId,
        resolvedId,
        access,
        mcpManager,
        true
      );
      if (skillText)
        return { content: [{ type: 'text', text: skillText }], isError: true as const };
      try {
        const result = await mcpManager.callToolByNameForAgent(
          serverName,
          toolName,
          args || {},
          callerAgentId,
          auth,
          agent.boardId || callerBoardId || null
        );
        const content: any[] = [{ type: 'text', text: result.result ?? result.error ?? '' }];
        if (Array.isArray(result.images)) {
          for (const img of result.images) {
            content.push({ type: 'image', data: img.data, mimeType: img.mediaType });
          }
        }
        return { content, ...(result.success ? {} : { isError: true as const }) };
      } catch (err: any) {
        return jsonError(
          `call_mcp_tool failed for ${serverName} → ${toolName}: ${err?.message || 'unknown error'}`
        );
      }
    }
  );

  return server;
}

/**
 * Express handler for the Pulsar Gateway MCP endpoint (Streamable HTTP).
 * X-Agent-Id / X-Board-Id are extracted by createMcpHttpHandler and passed to
 * the server builder so task tools and the proxy resolve the right agent/board.
 */
export function createPulsarGatewayMcpHandler(
  agentManager: any,
  mcpManager: any,
  skillManager: any
) {
  return createMcpHttpHandler('Pulsar Gateway', async ({ agentId, boardId }) => {
    const agent = agentId && agentManager.agents.get(agentId);
    const lazy = agent && (await usesLazySkills(agent));
    return createPulsarGatewayMcpServer(
      agentManager,
      mcpManager,
      skillManager,
      agentId,
      boardId,
      lazy
    );
  });
}
