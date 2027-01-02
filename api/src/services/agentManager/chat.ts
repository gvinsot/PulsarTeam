import type { LiveAgent } from './types.js';
import type { AgentManager, HandoffCallback } from './index.js';
import { NATIVE_TOOL_RULES } from '../../data/skills.js';
import { cancellable, throwIfStopped } from './cancellation.js';
import { waitForProjectSwitch } from './crud.js';
import {
  replayNativeToolHistory,
  interruptedWorkflowHistory,
  DEFAULT_CONTEXT_TOKENS,
} from './nativeToolHistory.js';
import { isLot2Enabled, replayFullResults } from './toolTraceDigest.js';
import { replaySettings } from './inLoopBudget.js';
// ─── Chat: sendMessage, _cleanMarkdown, _buildSystemPrompt, _assembleMessages,
//     _streamAndContinue, _processPostResponseActions ──
import { createProvider } from '../llmProviders.js';
import type { LlmRequestError } from './compaction.js';
import { isCliRunner } from '../runners.js';
import {
  saveAgent,
  getTasksByAgent,
  getTasksByAssignee,
  getActiveTaskForExecutor,
  getTaskByActionRunningAgent,
  updateTaskFields,
} from '../database.js';
import { nativeToolsForChat, type NativeToolCall } from '../nativeTools.js';
import { activeLoopLots, LoopMetricsRecorder, type LoopTurnMetrics } from './loopMetrics.js';
import {
  acquireChatLock,
  applyTaskPlan,
  concludeTurn,
  markTurnStarted,
  pruneHistory,
  recordUserMessage,
  recoverFromTurnError,
  runToolLoop,
  saveTurn,
  storeAssistantMessage,
  syncExecutionEnvironment,
  type ChatImage,
  type ChatTurn,
  type MessageMeta,
} from './chatTurn.js';
import { skillPrompt, mcpSectionParts } from './skillLoading.js';
import { getAgentBoardScope, agentsVisibleTo } from '../../lib/agentScope.js';
import { createHashedEmbedding, cosineSimilarity } from '../codeSearch/embedding.js';
import { effectiveCredentials, isAgentConfined } from '../security/externalRunProfile.js';
import {
  agentRosterLines,
  ragDocsSection,
  pluginsSection,
  credentialsSection,
  relevantTasksSection,
  byRecency,
  RECENT_TASKS_LIMIT,
  pluginBlock,
  ragDocBlock,
  type PluginLike,
  type RagDocLike,
} from './promptSections.js';
import {
  PromptBuilder,
  promptItem,
  recordPromptBreakdown,
  summarizeBreakdownForLog,
} from './promptBreakdown.js';
import { rootGuide } from './rootGuide.js';
import { PROMPT_CACHE_BOUNDARY, splitPromptCacheBoundary } from '../promptCache.js';

/** _safeMaxTokens never goes below this, even when the window is full. */
const OUTPUT_FLOOR_TOKENS = 1024;
/** Output budget truncation keeps free so an over-full turn can still answer. */
const MIN_USEFUL_OUTPUT_TOKENS = 8192;

export interface StreamOptions {
  toolsEnabled?: boolean;
  maxTokens?: number;
  lazySkills?: boolean;
  onInputEstimate?: (estimate: { messageTokens: number; contextTokens: number }) => void;
}

/** @this {import('./index.js').AgentManager} */
export const chatMethods = {
  /** Success/idle teardown for a chat turn: set status, drop the abort
   * controller, and release the top-level chat lock. Order matters — setStatus
   * runs BEFORE the abortController delete (mirrors the original success path).
   * Pass status=null to skip the setStatus call (e.g. agent-not-found exit). */
  _releaseChat(
    this: AgentManager,
    id: string,
    isTopLevel: boolean,
    status: 'idle' | null = 'idle'
  ): void {
    if (status) this.setStatus(id, status);
    this.abortControllers.delete(id);
    if (isTopLevel) this._chatLocks.delete(id);
  },

  /** Failure teardown for a chat turn (cleanup only — callers keep their own
   * `throw` so the catch-block control flow stays visible). Order matters — the
   * abortController is dropped BEFORE setStatus (mirrors the original error
   * path), and saveAgent is intentionally NOT awaited. The per-error delete of
   * agent._streamRetryCount / _compactionRetried stays at the call sites. */
  _failChat(
    this: AgentManager,
    agent: LiveAgent,
    id: string,
    isTopLevel: boolean,
    errMessage: string,
    finalStatus: 'error' | 'idle' = 'error'
  ): void {
    this.abortControllers.delete(id);
    agent.metrics.errors += 1;
    agent.currentThinking = '';
    this._emit('agent:thinking', {
      agentId: id,
      agentName: agent.name,
      project: agent.project || null,
      thinking: '',
    });
    this.setStatus(id, finalStatus, errMessage);
    saveAgent(agent);
    if (isTopLevel) this._chatLocks.delete(id);
  },

  // ─── Chat ───────────────────────────────────────────────────────────
  // One chat turn, step by step — each step is documented in chatTurn.ts.
  async sendMessage(
    this: AgentManager,
    id: string,
    userMessage: string,
    streamCallback?: HandoffCallback,
    delegationDepth: number = 0,
    messageMeta: MessageMeta | null = null,
    images: ChatImage[] | null = null
  ): Promise<any> {
    await waitForProjectSwitch(this.agents.get(id));
    const isTopLevel = delegationDepth === 0 && !messageMeta;
    if (isTopLevel && !acquireChatLock(this, id, userMessage)) return null;

    const agent = this.agents.get(id);
    if (!agent) {
      if (isTopLevel) this._chatLocks.delete(id);
      throw new Error('Agent not found');
    }
    const abortController = new AbortController();
    this.abortControllers.set(id, abortController);

    let started: ChatTurn | undefined;
    try {
      markTurnStarted(this, agent, userMessage, delegationDepth, messageMeta);
      await syncExecutionEnvironment(this, agent);
      throwIfStopped(abortController.signal);

      const messages: any[] = [];
      const skills = await skillPrompt(agent, this.skillManager);
      // The builder marks where the stable (cacheable) prefix ends; the marker is
      // stripped here and only its offset travels on, see promptCache.ts.
      const { content: systemContent, cachePrefixLength } = splitPromptCacheBoundary(
        await this._buildSystemPrompt(agent, id, delegationDepth, skills)
      );
      messages.push({ role: 'system', content: systemContent, cachePrefixLength });
      const { managesContext, isTaskExecution, activeTaskId } = await this._assembleMessages(
        agent,
        messages,
        systemContent,
        userMessage,
        delegationDepth,
        messageMeta,
        streamCallback,
        images
      );
      throwIfStopped(abortController.signal);
      if (agent.loadedSkills && agent.loadedSkills.taskId !== activeTaskId)
        delete agent.loadedSkills;

      const turn: ChatTurn = {
        manager: this,
        agent,
        id,
        userMessage,
        delegationDepth,
        messageMeta,
        images,
        isTopLevel,
        abortController,
        messages,
        systemContent,
        lazySkills: skills.lazy,
        managesContext,
        isTaskExecution,
        activeTaskId,
        loopMetrics:
          activeTaskId && !isCliRunner(agent)
            ? new LoopMetricsRecorder(
                agent,
                /^\s*\[SYSTEM REMINDER\]/.test(userMessage || ''),
                activeLoopLots(),
                replaySettings()
              )
            : null,
        loopOutcome: 'error',
        streamCallback,
        fullResponse: '',
        thinking: '',
        displayContent: '',
        postProcessingStarted: false,
      };
      applyTaskPlan(turn);
      const userEntry = await recordUserMessage(turn);
      // Sandbox streams mix model prose with tool progress/errors. Keep the
      // displayed transcript separately from model content so finishing the turn
      // does not replace everything the user saw with a tool-name placeholder.
      // Capture headless runs too, so opening their history gives the same result.
      if (!isCliRunner(agent)) {
        turn.streamCallback = chunk => {
          if (abortController.signal.aborted) return;
          turn.displayContent += chunk;
          streamCallback?.(chunk);
        };
      }

      started = turn;
      throwIfStopped(abortController.signal);
      const loop = await runToolLoop(turn, userEntry);
      turn.postProcessingStarted = true;
      storeAssistantMessage(turn, loop);
      await pruneHistory(agent);
      await saveTurn(turn);
      return await concludeTurn(turn, loop);
    } catch (err) {
      if (started) return await recoverFromTurnError(started, err);
      // Setup failed before a user entry was recorded. No turn to replay.
      if (this.abortControllers.get(id) === abortController) {
        const stopped = abortController.signal.aborted;
        this._failChat(
          agent,
          id,
          isTopLevel,
          err instanceof Error ? err.message : 'Chat setup failed',
          stopped ? 'idle' : 'error'
        );
      }
      throw err;
    } finally {
      if (started?.loopMetrics && started.activeTaskId && !started.loopMetrics.isEmpty) {
        this._recordLoopMetrics(
          started.activeTaskId,
          started.loopMetrics.entry(started.loopOutcome)
        );
      }
    }
  },

  _cleanMarkdown(this: AgentManager, response: string): string {
    return (response || '').replace(/<think>[\s\S]*?(<\/think>|$)/g, '').trim();
  },

  async _buildSystemPrompt(
    this: AgentManager,
    agent: LiveAgent,
    id: string,
    delegationDepth: number,
    turnSkills?: Awaited<ReturnType<typeof skillPrompt>>
  ): Promise<string> {
    // Order matters for prompt caching (promptCache.ts): every section that is
    // stable across turns comes first, then PROMPT_CACHE_BOUNDARY, then the
    // sections that change between turns (date, loaded-skills hint, roster
    // statuses, RAG docs, relevant tasks). The skill catalogue and the project
    // root tree are stable (the tree is cached by the executionManager; a root
    // change only invalidates the cache once). Anthropic caches the part before the
    // boundary; OpenAI caches any stable prefix on its own. Do not move a
    // per-turn section above the boundary: it would invalidate the cache on
    // every request.
    const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Paris' });
    // Every section goes through the builder, which records its size for the
    // Prompt Inspector (promptBreakdown.ts). prompt.text() is the prompt.
    const prompt = new PromptBuilder();
    prompt.add(
      'identity',
      'Identity & instructions',
      `Your name is "${agent.name}".${agent.role ? ` Your role: ${agent.role}.` : ''}\n\n${agent.instructions || 'You are a helpful AI assistant.'}`
    );

    // Everything this prompt may name about the rest of the instance — sibling
    // agents, boards, repos — is bounded by the agent's own tenant. Resolved
    // once here and threaded through every section below (lib/agentScope.ts).
    const boardScope = await getAgentBoardScope(agent);

    const skills = turnSkills ?? (await skillPrompt(agent, this.skillManager));
    prompt.add('plugins', 'Active Plugins', skills.instructions, skills.pluginItems);
    // Ids and descriptions only; which ones were loaded goes after the boundary.
    prompt.add(
      'available_skills',
      'Available Skills (lazy)',
      skills.catalogue,
      skills.catalogueItems
    );

    // Empty inside the external-task profile (security/externalRunProfile.ts).
    prompt.add('credentials', 'Agent Credentials', credentialsSection(effectiveCredentials(agent)));

    if (skills.directAccess) {
      const askableAgents = agentsVisibleTo(agent, Array.from(this.agents.values()), boardScope)
        .filter(a => a.id !== id && a.enabled !== false)
        .map(a => `- ${a.name} (${a.role})${a.project ? ` [project: ${a.project}]` : ''}`);
      if (askableAgents.length > 0) {
        prompt.add(
          'ask_agents',
          'Agents You Can Ask',
          `\n\n--- Agents You Can Ask ---\nUse the ask_agent tool for quick questions.\n${askableAgents.join('\n')}`
        );
      }
    }

    const mcp = await mcpSectionParts(this.mcpManager, skills.serverIds, id, skills.auth);
    prompt.add('mcp_tools', 'MCP Tools', mcp.tools, mcp.serverItems);
    prompt.add('code_search', 'Code Search', mcp.codeSearch);
    prompt.add('mcp_unavailable', 'MCP Servers Unavailable', mcp.unavailable);

    // A failed project switch may leave the runner on the previous checkout.
    const runnerProject = agent.project && this.executionManager?.getProject?.(id);
    const fileTree =
      agent.project && (!runnerProject || runnerProject === agent.project)
        ? this.executionManager?.getFileTree(id)
        : null;
    if (agent.project) {
      prompt.add(
        'project',
        'Project Context',
        `\n\n--- PROJECT CONTEXT ---\nYou are working on project: ${agent.project}\nYour current working directory is already the project root.\nAll file paths passed to native file tools are relative to this root (for example src/index.js, never /projects/${agent.project}/src/index.js). Do not use absolute paths or /projects/ prefixes.`
      );
      const guide = await rootGuide(agent, fileTree, this.executionManager);
      if (guide) {
        const pointer = `\nThis repository has ${guide} at its root: read it before your first edit (workflow, gates, invariants).`;
        prompt.add('project', 'Project Context', pointer, [promptItem(guide, pointer)]);
      }
    } else {
      prompt.add(
        'project',
        'Project Context',
        `\n\n--- PROJECT CONTEXT ---\nNo specific project is assigned yet. Use list_dir with path "." to discover available projects. You must navigate into a project folder before working. Pass paths prefixed with the project name, such as my-project/src/index.js. Do not create or modify files at the workspace root.`
      );
    }
    prompt.add(
      'project',
      'Project Context',
      `\nIMPORTANT: Your workspace is EPHEMERAL. Always commit and push after completing changes to preserve your work.`
    );
    // Chat still exposes file tools when Basic Tools is unassigned or deferred.
    if (!skills.instructions.includes(NATIVE_TOOL_RULES)) {
      prompt.add('project', 'Project Context', `\n${NATIVE_TOOL_RULES}`);
    }

    if (agent.project) {
      prompt.add(
        'project_tree',
        'Project root file tree',
        fileTree
          ? `\n\n--- PROJECT ROOT ---\n${fileTree}\n--- END ---\nUse list_dir to explore subdirectories.`
          : `\n\nUse list_dir with path "." to explore the project structure.`
      );
    }

    // ── Variable sections: everything below changes between turns. ──
    prompt.markCacheBoundary(PROMPT_CACHE_BOUNDARY);
    // Grows as skills are loaded during a task.
    prompt.add('loaded_skills', 'Skills already loaded', skills.loadedHint);
    prompt.add('date', "Today's date", `\n\nToday's date is ${todayStr}.`);

    if (agent.isLeader && delegationDepth === 0) {
      const availableAgents = agentRosterLines(
        agentsVisibleTo(agent, Array.from(this.agents.values()), boardScope),
        id
      );

      if (availableAgents.length > 0) {
        prompt.add(
          'swarm',
          'Available Swarm Agents',
          `\n\n--- Available Swarm Agents ---\nUse the Swarm API MCP tools to manage agents and assign tasks.\n${availableAgents.join('\n')}\n\nUse mcp_call with server "Swarm API", the desired tool name, and JSON arguments. Call list_boards before creating a task so you have a real board ID. When creating a task, pass board_id, task, and project.\n\nAgents may use report_error for blocking problems. Infrastructure errors (LLM crashes, connection failures, timeouts, authentication) appear as [System Error] notifications. When you check an agent with an error, decide whether to retry, reassign, provide guidance, or escalate to the user.`
        );
      } else {
        prompt.add(
          'swarm',
          'Available Swarm Agents',
          `\n\n--- Available Swarm Agents ---\nNo other agents are currently available in the swarm. You will need to complete tasks yourself or ask the user to create specialist agents.`
        );
      }

      const projectNames = await this._listAvailableProjects(boardScope);
      if (projectNames.length > 0) {
        prompt.add(
          'swarm',
          'Available Swarm Agents',
          `\n\nAvailable projects: ${projectNames.join(', ')}`
        );
      }
      prompt.add(
        'swarm',
        'Available Swarm Agents',
        `\n\n⚠️ IMPORTANT: When adding tasks to agents, always specify the project so the agent works in the correct directory. Agents without a project assignment work at the workspace root and cannot access project files correctly.`
      );
    }

    if (agent.ragDocuments.length > 0) {
      // Refresh stale URL-backed docs before rendering (chat-only side effect).
      for (const doc of agent.ragDocuments) {
        if (doc.type === 'url' && doc.url) {
          const lastFetched = doc.lastFetched ? new Date(doc.lastFetched).getTime() : 0;
          const staleAfterMs = 60 * 60 * 1000; // 1 hour
          if (Date.now() - lastFetched > staleAfterMs) {
            try {
              await this.refreshRagUrlDocument(id, doc.id);
            } catch (err: any) {
              console.warn(`[RAG] Failed to refresh URL doc "${doc.name}": ${err.message}`);
            }
          }
        }
      }
      // requireUrl=false → preserves the chat label rule (url doc without url
      // still renders "name (source: undefined)").
      prompt.add(
        'rag_docs',
        'Reference Documents',
        ragDocsSection(agent.ragDocuments, false),
        agent.ragDocuments.map((doc: RagDocLike) => promptItem(doc.name, ragDocBlock(doc, false)))
      );
    }

    // Inject only the 3 most-relevant active tasks into the system prompt,
    // ranked by a combined semantic + recency score against the latest
    // user message. Each task is text-truncated and stripped of commit
    // history to keep the prompt small. Older / overflow tasks remain
    // reachable through the native mcp_call tool on demand.
    //
    // Without this bound, agents that had accumulated many tasks shipped
    // 100+ KB / 30k tokens to Anthropic on every turn, which added minutes
    // of latency before the first response token.
    const SEMANTIC_WEIGHT = 0.7; // 70% semantic, 30% recency
    const RECENCY_HALF_LIFE_MS = 7 * 24 * 3600 * 1000; // 7 days

    const activeTasks = (await getTasksByAgent(id)).filter(
      t => this._isActiveTaskStatus(t.status) || t.status === 'error'
    );

    // Look for the latest user message to use as the relevance query.
    let relevanceQuery = '';
    const history = agent.conversationHistory || [];
    for (let i = history.length - 1; i >= 0; i--) {
      const msg = history[i];
      if (msg?.role === 'user' && typeof msg.content === 'string' && msg.content.trim()) {
        relevanceQuery = msg.content;
        break;
      }
    }

    let rankedTasks: any[];
    if (activeTasks.length <= RECENT_TASKS_LIMIT) {
      // All tasks fit — sort by recency just for a stable display order.
      rankedTasks = [...activeTasks].sort(byRecency);
    } else if (relevanceQuery) {
      // Combined score: cosine similarity (text + commits vs user query)
      // weighted with an exponential recency decay over `updatedAt`.
      const queryVec = createHashedEmbedding(relevanceQuery);
      const now = Date.now();
      const scored = activeTasks.map(task => {
        const corpus = [
          task.text || '',
          ...((task.commits || []) as any[]).map(c => c.message || ''),
        ].join('\n');
        const taskVec = createHashedEmbedding(corpus);
        const semantic = Math.max(0, cosineSimilarity(queryVec, taskVec));
        const updatedAt = new Date(task.updatedAt || task.createdAt || 0).getTime();
        const ageMs = Math.max(0, now - updatedAt);
        const recency = Math.exp(-ageMs / RECENCY_HALF_LIFE_MS);
        const score = SEMANTIC_WEIGHT * semantic + (1 - SEMANTIC_WEIGHT) * recency;
        return { task, score };
      });
      scored.sort((a, b) => b.score - a.score);
      rankedTasks = scored.slice(0, RECENT_TASKS_LIMIT).map(s => s.task);
    } else {
      // No user query (first turn or non-text content) → pure recency.
      rankedTasks = [...activeTasks].sort(byRecency).slice(0, RECENT_TASKS_LIMIT);
    }

    const tasksText = relevantTasksSection(
      rankedTasks,
      activeTasks.length,
      (s: string) => this._isActiveTaskStatus(s),
      (overflow: number) =>
        `(${overflow} other active task${overflow > 1 ? 's' : ''} omitted - ` +
        `use mcp_call on Swarm API with get_agent_tasks and agent_name "${agent.name}" to see all)\n`
    );
    prompt.add('tasks', 'Relevant Tasks', tasksText);
    const systemContent = prompt.text();
    const breakdown = prompt.breakdown(id, agent.name, 'chat');
    recordPromptBreakdown(breakdown);

    const pluginCount = skills.count;
    const resolvedCount = skills.resolved;
    const sections: string[] = [];
    if (systemContent.includes('Active Plugins') || systemContent.includes('Available Skills'))
      sections.push('plugins');
    if (systemContent.includes('AVAILABLE TOOLS')) sections.push('tools');
    if (systemContent.includes('MCP Tools')) sections.push('mcp');
    // Header as relevantTasksSection actually renders it (promptSections.ts) —
    // the old 'Current Task List' marker never matched, so the tasks block was
    // invisible in this log line.
    if (systemContent.includes('Relevant Tasks')) sections.push('tasks');
    if (systemContent.includes('PROJECT CONTEXT')) sections.push('project');
    if (systemContent.includes('Swarm Agents')) sections.push('swarm');
    const stableChars = systemContent.indexOf(PROMPT_CACHE_BOUNDARY);
    const totalChars = systemContent.length - PROMPT_CACHE_BOUNDARY.length;
    console.log(
      `📋 [System Prompt] Agent "${agent.name}" (${agent.provider}/${agent.model}): ${totalChars} chars (~${Math.round(totalChars / 4)} tokens, ${stableChars} stable) | sections: [${sections.join(', ')}] | plugins: ${resolvedCount}/${pluginCount} | project: ${agent.project || 'none'} | history: ${agent.conversationHistory.length} msgs | tokens by section: ${summarizeBreakdownForLog(breakdown)}`
    );

    return systemContent;
  },

  // Build the agent's base instructions for a CLI runner (claudecode, codex,
  // opencode, openclaw, hermes). Unlike _buildSystemPrompt, this is a
  // runner-focused variant: identity, collaboration context, reference docs,
  // plugin instructions, credentials, relevant tasks and project context.
  // CLI runners use their own native tools and real MCP.
  //
  // The runner-service fetches this via /api/internal/runner-instructions and
  // writes it into each CLI's native global instructions file (CLAUDE.md /
  // AGENTS.md), so it lands in the agent context in BOTH the interactive PTY
  // and headless execution paths. Returns '' when there is nothing meaningful
  // to inject (the runner then skips/clears the file).
  async buildRunnerInstructions(this: AgentManager, id: string): Promise<string> {
    const agent = this.agents.get(id);
    if (!agent) return '';

    const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Paris' });
    // Sizes recorded per section for the Prompt Inspector (promptBreakdown.ts).
    const prompt = new PromptBuilder();
    prompt.add(
      'identity',
      'Identity & instructions',
      `Your name is "${agent.name}".${agent.role ? ` Your role: ${agent.role}.` : ''}\n\nToday's date is ${todayStr}.\n\n${agent.instructions || 'You are a helpful AI assistant.'}`
    );

    const skills = await skillPrompt(agent, this.skillManager, true);
    // PulsarTeam tools — every CLI runner gets exactly ONE MCP server, the
    // Pulsar Gateway. Its task tools are always present; everything else
    // (plugins on you or your board, which can be added at any time) is reached
    // dynamically. Tell the agent to discover before acting.
    prompt.add(
      'pulsar_tools',
      'PulsarTeam Tools',
      `\n\n--- PulsarTeam Tools ---\n` +
        (skills.lazy
          ? 'Use load_skill for assigned skills, list_mcps for additional tools. '
          : 'Discover MCP tools with list_mcps. ') +
        'Use list_mcps({ server, tool }) for a schema. Invoke via Pulsar Gateway call_mcp_tool({ server, tool, args }).\n' +
        'Move your current task with native update_task({ status, comment }) (task_id auto-detected). To finish, commit and push changes first, then move the task with a summary.'
    );

    // Swarm-leader collaboration context — describe the real MCP tools, not the
    // direct-chat MCP dispatch. The Swarm API MCP server is assigned to the
    // agent separately (mcpManager) so the CLI sees those tools natively.
    if (agent.isLeader) {
      // Same tenant bound as the chat prompt — see _buildSystemPrompt.
      const boardScope = await getAgentBoardScope(agent);
      const availableAgents = agentRosterLines(
        agentsVisibleTo(agent, Array.from(this.agents.values()), boardScope),
        id
      );
      let swarmText = `\n\n--- Swarm Leadership ---\nYou lead a swarm of agents. The Swarm API server (run \`list_mcps\` to see it) exposes list_boards, add_task, list_agents and get_agent_status — invoke them via \`call_mcp_tool({ server: "Swarm API", tool, args })\` to assign work and monitor progress. When adding a task, always specify the project so the agent works in the correct directory.`;
      if (availableAgents.length > 0) {
        swarmText += `\n\nOther agents currently in the swarm:\n${availableAgents.join('\n')}`;
      } else {
        swarmText += `\n\nNo other agents are currently available — complete tasks yourself or ask the user to create specialist agents.`;
      }
      try {
        const projectNames = await this._listAvailableProjects(boardScope);
        if (projectNames.length > 0)
          swarmText += `\n\nAvailable projects: ${projectNames.join(', ')}`;
      } catch {
        /* best-effort */
      }
      prompt.add('swarm', 'Swarm Leadership', swarmText);
    }

    // Reference documents (RAG). Use the content already on the agent — the
    // chat path refreshes stale URL docs; here we keep it cheap and accept the
    // last-fetched content (re-written on the next spawn anyway).
    // requireUrl=true → runner only renders the source suffix when url is set.
    if (Array.isArray(agent.ragDocuments)) {
      prompt.add(
        'rag_docs',
        'Reference Documents',
        ragDocsSection(agent.ragDocuments, true),
        agent.ragDocuments.map((doc: RagDocLike) => promptItem(doc.name, ragDocBlock(doc, true)))
      );
    }

    // A CLI can fetch its instructions from a different replica.
    const confined = await isAgentConfined(agent);
    const agentSkills = agent.skills || [];
    if (skills.lazy && !confined) {
      prompt.add('plugins', 'Active Plugins', skills.instructions, skills.pluginItems);
      prompt.add(
        'available_skills',
        'Available Skills (lazy)',
        skills.catalogue,
        skills.catalogueItems
      );
      prompt.add('loaded_skills', 'Skills already loaded', skills.loadedHint);
      const mcp = await mcpSectionParts(this.mcpManager, skills.serverIds, id, skills.auth, true);
      prompt.add('mcp_tools', 'MCP Tools', mcp.tools, mcp.serverItems);
      prompt.add('code_search', 'Code Search', mcp.codeSearch);
      prompt.add('mcp_unavailable', 'MCP Servers Unavailable', mcp.unavailable);
    } else if (!skills.lazy && agentSkills.length > 0 && this.skillManager) {
      const resolvedPlugins = agentSkills
        .map((sid: string) => this.skillManager.getById(sid))
        .filter(Boolean);
      prompt.add(
        'plugins',
        'Active Plugins',
        pluginsSection(resolvedPlugins, true),
        resolvedPlugins.map((plugin: PluginLike) =>
          promptItem(plugin.name, pluginBlock(plugin, true), 'agent')
        )
      );
    }

    prompt.add(
      'credentials',
      'Agent Credentials',
      credentialsSection(confined ? {} : effectiveCredentials(agent))
    );

    // Relevant tasks — recency-ranked (kept light: no embedding pass here).
    const activeTasks = (await getTasksByAgent(id)).filter(
      t => this._isActiveTaskStatus(t.status) || t.status === 'error'
    );
    const rankedTasks = [...activeTasks].sort(byRecency).slice(0, RECENT_TASKS_LIMIT);
    const tasksText = relevantTasksSection(
      rankedTasks,
      activeTasks.length,
      (s: string) => this._isActiveTaskStatus(s),
      (overflow: number) =>
        `(${overflow} other active task${overflow > 1 ? 's' : ''} omitted — use the Swarm API MCP tools to list them all)\n`
    );
    prompt.add('tasks', 'Relevant Tasks', tasksText);

    // Project context — the CLI works in a real cwd.
    if (agent.project) {
      prompt.add(
        'project',
        'Project Context',
        `\n\n--- Project Context ---\nYou are working on project: ${agent.project}\nYour current working directory IS the project root; use ordinary relative paths.`
      );
    } else {
      prompt.add(
        'project',
        'Project Context',
        `\n\n--- Project Context ---\nNo specific project is assigned yet.`
      );
    }
    prompt.add(
      'project',
      'Project Context',
      `\nIMPORTANT: Your workspace is EPHEMERAL — always commit and push after completing changes to preserve your work.`
    );

    recordPromptBreakdown(prompt.breakdown(id, agent.name, 'runner'));
    return prompt.text();
  },

  async _assembleMessages(
    this: AgentManager,
    agent: LiveAgent,
    messages: any[],
    systemContent: string,
    userMessage: string,
    delegationDepth: number,
    messageMeta: any,
    streamCallback: any,
    images: any[] | null = null
  ): Promise<{ managesContext: boolean; isTaskExecution: boolean; activeTaskId: string | null }> {
    const earlyLlmConfig = this.resolveLlmConfig(agent);
    const managesContext = earlyLlmConfig.managesContext || false;
    if (managesContext) {
      console.log(
        `🧠 [Managed Context] "${agent.name}": model manages its own memory/compaction — skipping history & compaction`
      );
    }

    const contextLimit = earlyLlmConfig.contextLength || agent.contextLength || 8192;
    // Same default as the request itself (_streamAndContinue), not the 8192 above.
    const replayContext = earlyLlmConfig.contextLength || DEFAULT_CONTEXT_TOKENS;
    // Lot 2: last K results in full, older ones as one-line digests.
    const replayOptions = isLot2Enabled() ? { fullResults: replayFullResults() } : {};
    const { maxRecent, compactTrigger, compactReset, safetyRatio } =
      this._compactionThresholds(contextLimit);

    const isTopLevelUserMessage = delegationDepth === 0 && !messageMeta;
    const isNewDelegationTask = messageMeta?.type === 'delegation-task';
    const isWorkflowAction = messageMeta?.type === 'workflow-action';
    const shouldCompact = isTopLevelUserMessage || isNewDelegationTask;

    // Determine if agent is currently executing a task (has an active task with startedAt).
    // For direct user messages (isTopLevelUserMessage), chat context is scoped to the
    // last task's startedAt (or full history if no tasks were ever executed).
    // For workflow messages (tool-result, delegation, etc.), also check cross-agent assignments
    // so that utility agents (titles-manager, product-manager) get task-scoped history.
    const agentId = agent.id;
    // Active started task this agent is executing. getActiveTaskForExecutor
    // covers assignee/owner (incl. cross-agent assignments); the action_running
    // flag is the fallback for delegated executions where the executor differs.
    // Keep in sync with resolveExecutingTaskId (taskPlan.ts): todo_write keys
    // the plan with it, and the plan is shown for activeTaskId below.
    let activeTask: any = await getActiveTaskForExecutor(agentId);
    if (!activeTask) {
      const running = await getTaskByActionRunningAgent(agentId);
      if (running && running.startedAt) activeTask = running;
    }
    const isTaskExecution = !!activeTask;

    // Find the most recent task start time for this agent (used for chat context scoping).
    // When the user chats directly and no task is active, we still scope the history
    // to the last executed task's startedAt to avoid sending the entire history.
    let lastTaskStartTime: number | null = null;
    if (!isTaskExecution) {
      const _checkTime = (ts: any) => {
        if (ts && (!lastTaskStartTime || ts > lastTaskStartTime)) lastTaskStartTime = ts;
      };
      const _checkTask = (t: any) => {
        if (t.startedAt) _checkTime(new Date(t.startedAt).getTime());
        if (Array.isArray(t.history)) {
          for (const h of t.history) {
            if (h.type === 'execution' && h.startedAt) _checkTime(new Date(h.startedAt).getTime());
          }
        }
      };
      // Own tasks (any assignee) ∪ tasks assigned to this agent — the DB union
      // of what the in-memory scan (own + assignee/actionRunning) covered.
      const scoped = new Map<string, any>();
      for (const t of await getTasksByAgent(agentId)) scoped.set(t.id, t);
      for (const t of await getTasksByAssignee(agentId)) scoped.set(t.id, t);
      for (const t of scoped.values()) _checkTask(t);
    }

    // Proactive compaction: only during task execution, non-managed context.
    // Chat mode scopes to last task start — no compaction needed.
    // Workflow one-shot actions skip compaction (no history included).
    if (shouldCompact && !managesContext && isTaskExecution && !isWorkflowAction) {
      const nonSummaryMessages = agent.conversationHistory.filter(
        m => m.type !== 'compaction-summary'
      );

      if (agent._compactionArmed === undefined) {
        agent._compactionArmed = true;
      }
      if (!agent._compactionArmed && nonSummaryMessages.length <= compactReset) {
        agent._compactionArmed = true;
      }

      if (agent._compactionArmed && nonSummaryMessages.length > compactTrigger) {
        console.log(
          `🗜️  [Proactive Compact] "${agent.name}": ${nonSummaryMessages.length} messages — compacting to keep ${maxRecent} recent (context: ${contextLimit})`
        );
        if (streamCallback)
          streamCallback(
            `\n⏳ *Compacting conversation history (${nonSummaryMessages.length} messages)...*\n`
          );
        await this._compactHistory(agent, maxRecent);
        agent._compactionArmed = false;
      }
    }

    // Workflow actions (title, set_type, refine, decide) start one-shot — a
    // self-contained prompt with no prior conversation dragged in. Multi-turn
    // work within the action (tool-result continuations) still accumulates via
    // conversationHistory, since those follow-up calls are not workflow-action
    // messages.
    if (isWorkflowAction) {
      const resume = interruptedWorkflowHistory(agent.conversationHistory, messageMeta);
      messages.push(...resume);
      console.log(
        `📋 [Workflow Action] "${agent.name}": mode=${messageMeta.mode} — ${resume.length} interrupted turns resumed`
      );
    } else if (managesContext) {
      // Model manages its own context — only include history relevant to the current task.
      if (activeTask) {
        const taskStartTime = new Date(activeTask.startedAt).getTime();
        const startIdx = agent.conversationHistory.findIndex(
          m => m.timestamp && new Date(m.timestamp).getTime() >= taskStartTime
        );
        if (startIdx >= 0) {
          messages.push(...agent.conversationHistory.slice(startIdx));
        } else {
          // Fallback: no history newer than taskStartTime (fresh task after a context
          // switch or restart). Without this the model sees only the system prompt + the
          // new user message and often fails to emit proper tool calls.
          const summary = agent.conversationHistory.find(m => m.type === 'compaction-summary');
          const realMessages = agent.conversationHistory.filter(
            m => m.type !== 'compaction-summary'
          );
          if (summary) messages.push(summary);
          messages.push(...realMessages.slice(-maxRecent));
        }
        console.log(
          `📋 [Task Context] "${agent.name}": task execution (managed) — sending ${messages.length - 1} messages (of ${agent.conversationHistory.length} total)`
        );
      } else if (isTopLevelUserMessage) {
        // Direct user message with no active task: scope to last task's startedAt
        // to avoid sending the entire conversation history.
        let scopedToTask = false;
        if (lastTaskStartTime) {
          const startIdx = agent.conversationHistory.findIndex(
            m => m.timestamp && new Date(m.timestamp).getTime() >= lastTaskStartTime!
          );
          if (startIdx >= 0) {
            messages.push(...agent.conversationHistory.slice(startIdx));
            scopedToTask = true;
          }
        }
        if (!scopedToTask) {
          messages.push(...agent.conversationHistory);
        }
      }
      // Otherwise (workflow message, no active task): start fresh
    } else if (isTaskExecution) {
      // Task mode: only include messages from when the task started
      const taskStartTime = new Date(activeTask.startedAt).getTime();
      const startIdx = agent.conversationHistory.findIndex(
        m => m.timestamp && new Date(m.timestamp).getTime() >= taskStartTime
      );
      if (startIdx >= 0) {
        messages.push(...agent.conversationHistory.slice(startIdx));
      } else {
        // Fallback: send recent messages if no timestamp match
        const summary = agent.conversationHistory.find(m => m.type === 'compaction-summary');
        const realMessages = agent.conversationHistory.filter(m => m.type !== 'compaction-summary');
        if (summary) messages.push(summary);
        messages.push(...realMessages.slice(-maxRecent));
      }
      console.log(
        `📋 [Task Context] "${agent.name}": task execution — sending ${messages.length - 1} messages from task start (of ${agent.conversationHistory.length} total)`
      );
    } else {
      // Chat mode: scope to last task's startedAt to reduce context size.
      // Only sends the full history as fallback when no task has ever been executed.
      let scopedToTask = false;
      if (lastTaskStartTime) {
        const startIdx = agent.conversationHistory.findIndex(
          m => m.timestamp && new Date(m.timestamp).getTime() >= lastTaskStartTime!
        );
        if (startIdx >= 0) {
          messages.push(...agent.conversationHistory.slice(startIdx));
          scopedToTask = true;
        }
      }
      if (!scopedToTask) {
        // Fallback: send full history (no task history found or no matching messages)
        const summary = agent.conversationHistory.find(m => m.type === 'compaction-summary');
        const realMessages = agent.conversationHistory.filter(m => m.type !== 'compaction-summary');
        if (summary) messages.push(summary);
        messages.push(...realMessages);
      }
      console.log(
        `📋 [Chat Context] "${agent.name}": chat mode — sending ${messages.length - 1} messages${scopedToTask ? ' (scoped to last task start)' : ' (full history)'} of ${agent.conversationHistory.length} total`
      );
    }

    const userMsg: any = { role: 'user', content: userMessage };
    if (images && images.length > 0) userMsg.images = images;
    messages.push(userMsg);
    if (!isCliRunner(agent)) {
      messages.splice(
        0,
        messages.length,
        ...replayNativeToolHistory(messages, replayContext, replayOptions)
      );
    }

    // Safety token check: only during task execution, non-managed context.
    // Chat mode scopes to last task start — no token-based compaction.
    if (shouldCompact && !managesContext && isTaskExecution) {
      const realMessages = agent.conversationHistory.filter(m => m.type !== 'compaction-summary');
      const estimatedTokens = this._estimateTokens(messages);
      if (estimatedTokens > contextLimit * safetyRatio && realMessages.length > maxRecent) {
        const emergencyKeep = Math.max(6, Math.floor(maxRecent * 0.6));
        console.log(
          `🗜️  [Token Compact] "${agent.name}": estimated ${estimatedTokens} tokens vs ${contextLimit} limit — compacting to keep ${emergencyKeep}`
        );
        if (streamCallback)
          streamCallback(`\n⏳ *Compacting conversation history (token limit)...*\n`);
        await this._compactHistory(agent, emergencyKeep);
        agent._compactionArmed = false;
        // Keep the cache offset sendMessage put on the system message.
        const { cachePrefixLength } =
          messages.find((m: { role?: string }) => m.role === 'system') || {};
        messages.length = 0;
        if (systemContent) {
          messages.push({ role: 'system', content: systemContent, cachePrefixLength });
        }
        const newSummary = agent.conversationHistory.find(m => m.type === 'compaction-summary');
        const newReal = agent.conversationHistory.filter(m => m.type !== 'compaction-summary');
        if (newSummary) messages.push(newSummary);
        messages.push(...newReal);
        const rebuildMsg: any = { role: 'user', content: userMessage };
        if (images && images.length > 0) rebuildMsg.images = images;
        messages.push(rebuildMsg);
        if (!isCliRunner(agent)) {
          messages.splice(
            0,
            messages.length,
            ...replayNativeToolHistory(messages, replayContext, replayOptions)
          );
        }
      }
    }

    return { managesContext, isTaskExecution, activeTaskId: activeTask?.id || null };
  },

  /** Consume one provider stream to completion and return this call's deltas.
   * Shared by _streamAndContinue's initial pass and its continuation passes —
   * the only differences are maxTokens, the runner session id sent in this
   * call, and the per-pass log lines (gated on `isContinuation`). The caller
   * keeps the cumulative fullResponse/thinkingBuffer/outputTokens. */
  async _consumeStream(
    this: AgentManager,
    provider: any,
    messages: any[],
    ctx: {
      agent: LiveAgent;
      id: string;
      useCliRunner: boolean;
      streamCallback: any;
      abortController: AbortController;
      contextTokens: number;
      activeTaskId: string | null;
      sessionKey: string;
      runnerSessionId: string | undefined;
      maxTokens: number;
      llmConfig: any;
      isContinuation: boolean;
      tools: any[];
    }
  ): Promise<{
    text: string;
    thinking: string;
    finishReason: string | null;
    inputTokens: number;
    outputTokens: number;
    toolCalls: NativeToolCall[];
  }> {
    const {
      agent,
      id,
      useCliRunner,
      streamCallback,
      abortController,
      contextTokens,
      activeTaskId,
      sessionKey,
      runnerSessionId,
      maxTokens,
      llmConfig,
      isContinuation,
      tools,
    } = ctx;
    let text = '';
    let thinking = '';
    let finishReason: string | null = null;
    let inputTokens = 0;
    let outputTokens = 0;
    let toolCalls: NativeToolCall[] = [];

    throwIfStopped(abortController.signal);
    for await (const chunk of provider.chatStream(messages, {
      temperature: llmConfig.temperature,
      reasoningEffort: llmConfig.reasoningEffort,
      maxTokens,
      contextLength: llmConfig.contextLength || 0,
      isReasoning: llmConfig.isReasoning || agent.isReasoning || false,
      signal: abortController.signal,
      taskId: activeTaskId || undefined,
      runnerSessionId,
      tools,
    })) {
      if (abortController.signal.aborted) {
        throw new Error('Agent stopped by user');
      }

      if (chunk.type === 'thinking') {
        if (useCliRunner) {
          continue;
        } else {
          thinking += chunk.text;
          agent.currentThinking = thinking;
          this._emit('agent:thinking', {
            agentId: id,
            agentName: agent.name,
            project: agent.project || null,
            thinking: agent.currentThinking,
          });
        }
      }

      if (chunk.type === 'text') {
        text += chunk.text;
        if (!useCliRunner && streamCallback) streamCallback(chunk.text);
      }
      if (chunk.type === 'tool_calls') {
        toolCalls = chunk.toolCalls || [];
      }
      if (chunk.type === 'done') {
        if (chunk.usage) {
          const inTok = chunk.usage.inputTokens || 0;
          const outTok = chunk.usage.outputTokens || 0;
          const cache = {
            read: chunk.usage.cacheReadTokens || 0,
            write: chunk.usage.cacheCreationTokens || 0,
          };
          const cost = chunk.usage.costUsd ?? null;
          agent.metrics.totalTokensIn += inTok;
          agent.metrics.totalTokensOut += outTok;
          inputTokens += inTok;
          outputTokens += outTok;
          if (cost != null && cost > 0) {
            this._recordUsageDirect(agent, inTok, outTok, cost, contextTokens, cache);
          } else {
            this._recordUsage(agent, inTok, outTok, contextTokens, cache);
          }
          console.log(
            `📊 [Token] "${agent.name}"${isContinuation ? ' (cont)' : ''}: in=${inTok} (cache read=${cache.read} write=${cache.write}) out=${outTok} ctx=${contextTokens} cost=${cost != null ? '$' + cost.toFixed(4) : 'calc'}`
          );
        } else if (!isContinuation) {
          console.warn(`⚠️ [Token] "${agent.name}": done event with no usage data`);
        }
        if (chunk.runnerSessionId && chunk.runnerSessionId !== runnerSessionId) {
          agent.runnerSessions[sessionKey] = chunk.runnerSessionId;
          if (!isContinuation) {
            console.log(
              `🔑 [Session] "${agent.name}" task=${sessionKey} → runner session ${chunk.runnerSessionId.slice(0, 12)}`
            );
          }
        }
        if (chunk.finishReason) {
          finishReason = chunk.finishReason;
        }
      }
    }

    return { text, thinking, finishReason, inputTokens, outputTokens, toolCalls };
  },

  /** Stream one turn to completion, auto-continuing while the provider stops on
   * finish_reason=length. "Continue" here means continuation of a truncated
   * response, never cross-agent delegation. */
  async _streamAndContinue(
    this: AgentManager,
    agent: LiveAgent,
    id: string,
    messages: any[],
    llmConfig: any,
    streamCallback: any,
    abortController: AbortController,
    activeTaskId: string | null = null,
    options: StreamOptions = {}
  ): Promise<{
    fullResponse: string;
    thinkingBuffer: string;
    finishReason: string | null;
    inputTokens: number;
    outputTokens: number;
    durationMs: number;
    /** Provider requests made (1 + length continuations). */
    llmCalls: number;
    toolCalls: NativeToolCall[];
  }> {
    throwIfStopped(abortController.signal);
    // When the agent is bound to a CLI runner (opencode, openclaw, hermes,
    // codex, claudecode), route the chat call through the runner-service so
    // the CLI is the one talking to the LLM with the user-selected
    // provider/model/apiKey forwarded via X-LLM-Config. Falls back to the
    // direct provider when no CLI runner is set. CLI-runner identity is the
    // single source of truth in runners.ts (isCliRunner — recognises the
    // deprecated 'coder' alias and lowercases the runner id); createProvider
    // resolves the alias to the runner-service URL.
    const useCliRunner = isCliRunner(agent);
    const provider = createProvider({
      runnerNode: agent.runnerNode,
      provider: useCliRunner ? agent.runner : llmConfig.provider,
      model: llmConfig.model,
      reasoningEffort: llmConfig.reasoningEffort,
      endpoint: llmConfig.endpoint,
      apiKey: llmConfig.apiKey,
      agentId: id,
      ownerId: agent.ownerId || null,
      permissions: agent.permissions || null,
      // Only forward the LLM config when an actual config is selected.
      // With llmConfigId="" ("Default LLM") the runner falls back to its
      // built-in credentials.
      llmConfig:
        useCliRunner && (agent.llmConfigId || llmConfig.reasoningEffort)
          ? {
              provider: llmConfig.provider,
              model: llmConfig.model,
              apiKey: llmConfig.apiKey,
              endpoint: llmConfig.endpoint || null,
              reasoningEffort: llmConfig.reasoningEffort,
            }
          : null,
    });

    let fullResponse = '';
    let thinkingBuffer = '';
    let finishReason: string | null = null;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let toolCalls: NativeToolCall[] = [];
    // CLI runners have a real terminal surface. Their upstream "thinking"
    // deltas are console activity mirrored to xterm by the runner-service,
    // so the chat history must not reflow them as markdown/text.
    const responseStartedAt = Date.now();

    const tools =
      useCliRunner || options.toolsEnabled === false
        ? []
        : nativeToolsForChat(options.lazySkills ?? agent.skillLoading === 'lazy');
    // Tool schemas travel alongside the messages on every request.
    const schemaTokens = tools.length
      ? this._estimateTokens([{ content: JSON.stringify(tools) }])
      : 0;
    const contextLength = llmConfig.contextLength || agent.contextLength || DEFAULT_CONTEXT_TOKENS;
    const desiredMaxTokens = Math.min(
      llmConfig.maxTokens || agent.maxTokens || 4096,
      options.maxTokens ?? Infinity
    );
    const capMaxTokens = () =>
      Math.min(this._safeMaxTokens(messages, agent, llmConfig, schemaTokens), desiredMaxTokens);
    // Provider errors carry no request size; attach it (see _classifyLlmRequestError).
    const consume = async (context: Parameters<AgentManager['_consumeStream']>[2]) => {
      try {
        return await cancellable<Awaited<ReturnType<AgentManager['_consumeStream']>>>(
          abortController.signal,
          () => this._consumeStream(provider, messages, context)
        );
      } catch (err) {
        throw this._classifyLlmRequestError(
          err as LlmRequestError,
          context.contextTokens,
          context.maxTokens,
          contextLength
        );
      }
    };

    // Truncating to keep only the 1024-token floor free leaves a reasoning
    // model nothing to answer with: it spends the floor thinking, stops on
    // finish_reason=length, and the turn dies. Reserve a usable budget.
    let safeMaxTokens = capMaxTokens();
    const outputReserve = Math.max(
      safeMaxTokens,
      Math.min(desiredMaxTokens, MIN_USEFUL_OUTPUT_TOKENS)
    );
    if (this._truncateMessagesToFit(messages, contextLength, outputReserve + schemaTokens)) {
      safeMaxTokens = capMaxTokens();
    }

    // Estimate context size (tokens in the messages array sent to the LLM)
    const estimatedContextTokens = this._estimateTokens(messages) + schemaTokens;

    // CLI session ID (Claude Code's --resume UUID) is persisted on the agent,
    // keyed by task so the same agent can have parallel sessions across tasks.
    // The runner uses it as a fast-path hint; on miss (different runner, JSONL
    // never created here) it mints a fresh UUID and replays history, then
    // returns the new UUID on the `done` event for us to persist.
    // CLI session IDs refer to files on one runner's filesystem.
    const taskSession = activeTaskId || '_default';
    const sessionKey = agent.runnerNode ? `${agent.runnerNode}:${taskSession}` : taskSession;
    if (!agent.runnerSessions || typeof agent.runnerSessions !== 'object')
      agent.runnerSessions = {};
    const initialRunnerSessionId: string | undefined = agent.runnerSessions[sessionKey];

    if (!useCliRunner && options.onInputEstimate) {
      options.onInputEstimate({
        messageTokens: this._estimateTokens(messages.slice(-1)),
        contextTokens: estimatedContextTokens,
      });
    }
    const first = await consume({
      agent,
      id,
      useCliRunner,
      streamCallback,
      abortController,
      contextTokens: estimatedContextTokens,
      activeTaskId,
      sessionKey,
      runnerSessionId: initialRunnerSessionId,
      maxTokens: safeMaxTokens,
      llmConfig,
      isContinuation: false,
      tools,
    });
    fullResponse += first.text;
    thinkingBuffer += first.thinking;
    totalInputTokens += first.inputTokens;
    totalOutputTokens += first.outputTokens;
    finishReason = first.finishReason;
    toolCalls = first.toolCalls;

    // ── Auto-continuation ──
    const MAX_CONTINUATIONS = 3;
    let continuationCount = 0;
    let lastMaxTokens = safeMaxTokens;
    while (finishReason === 'length' && continuationCount < MAX_CONTINUATIONS) {
      // Stopped at the floor because the window is full, not because the
      // answer is long: a continuation only adds to that context. Report it
      // as a context error so the caller compacts instead.
      if (lastMaxTokens <= OUTPUT_FLOOR_TOKENS && desiredMaxTokens > OUTPUT_FLOOR_TOKENS) {
        throw new Error(
          `Context window saturated: ~${this._estimateTokens(messages)} input tokens leave only ${lastMaxTokens} output tokens (context ${contextLength})`
        );
      }
      continuationCount++;
      console.log(
        `🔄 [Continuation ${continuationCount}/${MAX_CONTINUATIONS}] "${agent.name}": response was truncated (finish_reason=length), requesting continuation...`
      );
      if (streamCallback) streamCallback(`\n⏳ *Response truncated, continuing...*\n`);

      // An empty assistant message (all output went to reasoning) is
      // rejected by providers such as Mistral — ask for the answer instead.
      const pushed = fullResponse ? 2 : 1;
      if (fullResponse) {
        messages.push({ role: 'assistant', content: fullResponse });
        messages.push({
          role: 'user',
          content:
            'Your previous response was cut off because it exceeded the maximum output length. Continue EXACTLY from where you stopped. Do not repeat anything you already wrote — just output the remaining content.',
        });
      } else {
        messages.push({
          role: 'user',
          content:
            'Your previous response was cut off before you wrote any answer: the output limit was spent on reasoning. Keep your reasoning short and answer now.',
        });
      }

      finishReason = null;
      this._truncateMessagesToFit(messages, contextLength, capMaxTokens() + schemaTokens);
      const contMaxTokens = capMaxTokens();
      lastMaxTokens = contMaxTokens;
      const contContextTokens = this._estimateTokens(messages) + schemaTokens;
      try {
        const cont = await consume({
          agent,
          id,
          useCliRunner,
          streamCallback,
          abortController,
          contextTokens: contContextTokens,
          activeTaskId,
          sessionKey,
          runnerSessionId: agent.runnerSessions?.[sessionKey],
          maxTokens: contMaxTokens,
          llmConfig,
          isContinuation: true,
          tools,
        });
        fullResponse += cont.text;
        thinkingBuffer += cont.thinking;
        totalInputTokens += cont.inputTokens;
        totalOutputTokens += cont.outputTokens;
        finishReason = cont.finishReason;
        toolCalls = cont.toolCalls;
      } finally {
        // A failed continuation may be retried with the same live prompt.
        messages.splice(-pushed, pushed);
      }
    }

    if (continuationCount > 0 && finishReason === 'length') {
      console.log(
        `⚠️  [Continuation] "${agent.name}": still truncated after ${MAX_CONTINUATIONS} continuations`
      );
    }

    return {
      fullResponse,
      thinkingBuffer,
      finishReason,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      durationMs: Date.now() - responseStartedAt,
      llmCalls: 1 + continuationCount,
      toolCalls,
    };
  },

  /** Append one native turn's metrics to the task history. Fire-and-forget: a
   * metrics write must never fail or delay the turn it describes. */
  _recordLoopMetrics(this: AgentManager, taskId: string, entry: LoopTurnMetrics): void {
    updateTaskFields(taskId, { historyAppend: [entry] }).then(
      updated => {
        if (!updated) console.warn(`⚠️ [LoopMetrics] Not recorded for task ${taskId}`);
      },
      (err: unknown) =>
        console.warn(
          `⚠️ [LoopMetrics] Write failed for task ${taskId}: ${err instanceof Error ? err.message : String(err)}`
        )
    );
  },

  async _processPostResponseActions(
    this: AgentManager,
    agent: LiveAgent,
    id: string,
    fullResponse: string,
    delegationDepth: number
  ): Promise<{ earlyReturn?: any }> {
    const isTopLevel = delegationDepth === 0;

    // ── Rate limit detection ──
    const rateLimitInfo = this._parseRateLimitReset(fullResponse);
    if (rateLimitInfo) {
      agent.conversationHistory.pop();
      this._releaseChat(id, isTopLevel);
      const err = Object.assign(
        new Error(`Rate limit reached — resets at ${rateLimitInfo.resetLabel}`),
        {
          isRateLimit: true,
          retryAt: rateLimitInfo.retryAt,
          resetLabel: rateLimitInfo.resetLabel,
        }
      );
      throw err;
    }

    return { earlyReturn: null };
  },
};
