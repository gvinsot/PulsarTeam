import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { createMcpHttpHandler } from './mcpHttpHandler.js';
import { jsonError } from './mcpResponses.js';
import { isCliRunner } from './runners.js';
import { NATIVE_TOOL_DEFINITIONS } from './nativeTools.js';
import {
  listMcpServersForAgent,
  mcpOverview,
  type AgentToolSource,
  type PluginSource,
} from './pulsarGatewayMcp.js';
import type { Agent } from './database/agents.js';
import { isAgentConfined } from './security/externalRunProfile.js';
import { errorMessage } from '../lib/errors.js';
import { usesLazySkills } from './agentManager/skillLoading.js';
import {
  CHARS_PER_TOKEN,
  estimateTokens,
  formatPromptBreakdown,
  getLastPromptBreakdown,
  promptItem,
  type PromptBreakdown,
  type PromptSectionItem,
} from './agentManager/promptBreakdown.js';

/**
 * Prompt Inspector MCP: lets an agent see what its own system prompt costs,
 * section by section, plugin by plugin and MCP server by MCP server. It is the
 * baseline before optimizing the prompt (see agentManager/promptBreakdown.ts).
 *
 * agentContext:true → mcpManager forwards X-Agent-Id, which createMcpHttpHandler
 * authorizes at 'edit' level. The tool only ever reports on THAT agent: there is
 * no argument to inspect another agent, so it cannot leak another tenant's
 * prompt (plugin instructions, credentials names, tasks).
 *
 * Besides the system prompt itself, it reports what is sent with every request
 * but lives outside it (chat: native tool definitions) and, for CLI runners,
 * what an MCP discovery costs when the agent calls list_mcps (the MCP tool
 * schemas are not in a runner's instructions; they arrive as that tool result).
 */

/** What is not in the system prompt but still costs context. */
export interface ExtraCost {
  id: string;
  label: string;
  chars: number;
  tokens: number;
  note: string;
  items?: PromptSectionItem[];
}

/** The part of AgentManager the inspector uses. */
export interface InspectorAgentManager {
  agents: Map<string, Agent>;
  buildRunnerInstructions(id: string): Promise<string>;
  _buildSystemPrompt(agent: Agent, id: string, delegationDepth: number): Promise<string>;
}

export interface PromptInspectorDeps {
  agentManager: InspectorAgentManager;
  mcpManager: AgentToolSource;
  skillManager: PluginSource;
}

/**
 * The chat request's native tool schemas (sent with every chat turn). Same
 * selection as chat.ts: load_skill is only sent in lazy skill-loading mode.
 */
export function nativeToolsCost(lazySkills: boolean): ExtraCost {
  const sent = NATIVE_TOOL_DEFINITIONS.filter(
    def => lazySkills || def.function.name !== 'load_skill'
  );
  const items = sent.map(def => {
    const chars = JSON.stringify(def).length;
    return { name: def.function.name, chars, tokens: estimateTokens(chars) };
  });
  const chars = JSON.stringify(sent).length;
  return {
    id: 'native_tools',
    label: 'Native tool definitions',
    chars,
    tokens: estimateTokens(chars),
    note: 'Sent as tool schemas with every chat request, outside the system prompt.',
    items,
  };
}

/** What a list_mcps call returns to a CLI runner, per MCP server. */
export async function listMcpsCost(
  deps: PromptInspectorDeps,
  agent: Agent,
  agentId: string,
  boardId: string | null
): Promise<ExtraCost | null> {
  if (await isAgentConfined(agent)) return null;
  const { mcps } = await listMcpServersForAgent(
    deps.mcpManager,
    deps.skillManager,
    agent,
    agentId,
    boardId
  );
  // Measure what list_mcps actually returns: its compact overview.
  const listing = mcpOverview(mcps);
  const items = listing.mcps.map(entry =>
    promptItem(
      entry.server,
      JSON.stringify(entry),
      `${entry.tools.length} tool${entry.tools.length > 1 ? 's' : ''}`
    )
  );
  const chars = JSON.stringify(listing).length;
  return {
    id: 'list_mcps',
    label: 'list_mcps result (on demand)',
    chars,
    tokens: estimateTokens(chars),
    note: "Not in the instructions: returned each time the agent calls the gateway list_mcps tool (overview; list_mcps({ server }) adds one server's full schemas).",
    items,
  };
}

function formatExtra(extra: ExtraCost, maxItems: number): string {
  const lines = [
    `${extra.label} [${extra.id}]: ${extra.chars} chars, ~${extra.tokens} tokens — ${extra.note}`,
  ];
  const items = [...(extra.items || [])].sort((a, b) => b.chars - a.chars);
  for (const item of items.slice(0, maxItems)) {
    lines.push(
      `- ${item.name}: ${item.chars} chars, ~${item.tokens} tokens${item.detail ? ` (${item.detail})` : ''}`
    );
  }
  if (items.length > maxItems) lines.push(`- … ${items.length - maxItems} more`);
  return lines.join('\n');
}

/** Build (or reuse) the breakdown of `agentId`'s own prompt. */
export async function inspectAgentPrompt(
  deps: PromptInspectorDeps,
  agentId: string,
  boardId: string | null,
  refresh: boolean
): Promise<{ breakdown: PromptBreakdown; extras: ExtraCost[] }> {
  const agent = deps.agentManager.agents.get(agentId);
  if (!agent) throw new Error(`Agent not found: ${agentId}`);
  const runner = isCliRunner(agent);

  let breakdown = refresh ? null : getLastPromptBreakdown(agentId);
  if (!breakdown) {
    // Building the prompt records its breakdown (promptBreakdown.ts).
    if (runner) await deps.agentManager.buildRunnerInstructions(agentId);
    else await deps.agentManager._buildSystemPrompt(agent, agentId, 0);
    breakdown = getLastPromptBreakdown(agentId);
  }
  if (!breakdown) throw new Error('The prompt breakdown could not be computed.');

  const extras: ExtraCost[] = [];
  if (runner) {
    const listCost = await listMcpsCost(deps, agent, agentId, boardId);
    if (listCost) extras.push(listCost);
  } else {
    // Lazy mode may be inherited from the board (skillLoading.ts).
    extras.push(nativeToolsCost(await usesLazySkills(agent)));
  }
  return { breakdown, extras };
}

export function createPromptInspectorMcpServer(
  deps: PromptInspectorDeps,
  callerAgentId: string | null,
  callerBoardId: string | null
) {
  const server = new McpServer({ name: 'Prompt Inspector', version: '1.0.0' });

  server.tool(
    'get_prompt_breakdown',
    `Show how YOUR system prompt is split: characters and estimated tokens (chars/${CHARS_PER_TOKEN}) per section (identity, plugins, MCP tools, tasks, project…), per plugin and per MCP server, largest first. Also reports what costs context outside the prompt (chat: native tool schemas; CLI runners: the list_mcps result per server). Use it to find what to trim.`,
    {
      refresh: z
        .boolean()
        .optional()
        .describe(
          'Rebuild the prompt now (default true). false reuses the breakdown of the last prompt actually sent.'
        ),
      max_items: z
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .describe('Items listed per section (plugins, MCP servers), default 20.'),
    },
    async ({ refresh, max_items }) => {
      if (!callerAgentId) {
        return jsonError('No agent context: get_prompt_breakdown reports on the calling agent.');
      }
      try {
        const maxItems = max_items ?? 20;
        const { breakdown, extras } = await inspectAgentPrompt(
          deps,
          callerAgentId,
          callerBoardId,
          refresh ?? true
        );
        const report = [
          formatPromptBreakdown(breakdown, maxItems),
          ...(extras.length
            ? ['', 'Outside the system prompt:', ...extras.map(e => formatExtra(e, maxItems))]
            : []),
        ].join('\n');
        return {
          content: [
            {
              type: 'text' as const,
              text: `${report}\n\nJSON:\n${JSON.stringify({ breakdown, extras })}`,
            },
          ],
        };
      } catch (err) {
        return jsonError(errorMessage(err));
      }
    }
  );

  return server;
}

export function createPromptInspectorMcpHandler(deps: PromptInspectorDeps) {
  return createMcpHttpHandler('Prompt Inspector', ctx =>
    createPromptInspectorMcpServer(deps, ctx.agentId, ctx.boardId)
  );
}
