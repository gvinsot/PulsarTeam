import { resolveReasoningEffort } from '../../schemas/reasoningEffort.js';
import type { RunnerHardware } from '../../lib/runnerHardware.js';
// ─── AgentManager: class shell + constructor + mixin assembly ─────────────────
import {
  getAllAgents,
  getAllLlmConfigs,
  recordTokenUsage,
  getTaskByIdPrefix,
} from '../database.js';
import { v4 as uuidv4 } from 'uuid';
import { WsEmitter } from '../../ws/emitter.js';
import { projectObject, type FieldProjection } from '../../lib/projection.js';
import type { Task, TaskWriteInput } from '../database/tasks.js';
import type { RecurrenceInput, RecurrenceTask } from '../taskRecurrence.js';
import {
  reportLoadedConflicts,
  setAgentSyncListener,
  type Agent,
  type AgentSyncEvent,
} from '../database/agents.js';
import { toLiveAgent, type LiveAgent, type TaskVerdict } from './types.js';
import type { NativeToolCall } from '../nativeTools.js';
import type { LoopTurnMetrics } from './loopMetrics.js';
import type { SessionClaims } from '../../middleware/session.js';
import type { SecurityFlag, TaskTrustLevel } from '../../lib/taskTrust.js';

import { crudMethods } from './crud.js';
import { lifecycleMethods } from './lifecycle.js';
import { chatMethods, type StreamOptions } from './chat.js';
import { toolsMethods } from './tools.js';
import { parsingMethods } from './parsing.js';
import { tasksMethods } from './tasks.js';
import { workflowMethods } from './workflow.js';
import { compactionMethods, type LlmRequestError } from './compaction.js';
import { defaultAgentListProjection } from './projection.js';
import { cacheRatesFor, priceTokens, type CacheTokens } from '../promptCache.js';

/** One entry of a `getLastMessages` payload: a stored conversation message plus
 * the position it holds in the agent's FULL history (not in the returned
 * window), which is what lets a caller cite or truncate at it. */
export interface LastMessageEntry {
  index: number;
  role: string;
  content: string;
  timestamp: string | null;
  type: string | null;
}

/** What `getLastMessages` / `getLastMessagesByName` return: the tail of one
 * agent's conversation, with the counts needed to place the window. */
export interface LastMessages {
  agentId: string;
  agentName: string;
  project: string | null;
  status?: string;
  totalMessages: number;
  returned: number;
  /** The clamped limit actually applied (1..50), not the one requested. */
  limit: number;
  messages: LastMessageEntry[];
}

/**
 * Streaming sink for a fan-out call: every chunk is tagged with the agent that
 * produced it, because several agents stream into the same socket at once.
 */
export type StreamCallback = (agentId: string, chunk: string) => void;

/** Streaming sink for a single-agent call — chunks arrive in order, untagged. */
export type HandoffCallback = (chunk: string) => void;

// ─── Interface merging: declare all mixin methods on AgentManager ─────────────
export interface AgentManager {
  // ── crud.ts ──
  create(config: any): Promise<any>;
  createBatch(config: any, size: number): Promise<any[]>;
  convertToBatch(id: string, size: number): Promise<any[] | null>;
  update(id: string, updates: any): Promise<any>;
  delete(id: string): Promise<boolean>;
  _forgetAgent(id: string): void;
  resetInstructionsByRole(role: string): Promise<{ error: string | null; reset: string[] }>;
  updateAllProjects(project: string | null, agentIdFilter?: Set<string> | null): Promise<any[]>;

  // ── getters.ts ──
  getAll(projection?: FieldProjection | null): any[];
  // `userBoardIds` stays optional because the unscoped swarm-leader handlers
  // (routes/lib/agentStatusHandlers.ts) have no board set to pass. Omitting it
  // now CLOSES the filter — board-scoped agents are hidden unless `role` is
  // 'admin' — so `role` must be passed for an admin caller to keep seeing them.
  getAllForUser(
    userId: string,
    role?: string | null,
    userBoardIds?: Set<string>,
    projection?: FieldProjection | null
  ): any[];
  _agentsForUser(userId: string, role?: string | null, userBoardIds?: Set<string>): any[];
  getById(id: string, projection?: FieldProjection | null): any | null;
  getLastMessages(agentId: string, limit?: number): LastMessages | null;
  getLastMessagesByName(agentName: string, limit?: number): LastMessages | null;

  // ── status.ts ──
  _tasksByAgentMap(): Promise<Map<string, any[]>>;
  _buildAgentStatus(agent: LiveAgent, todoList: any[]): any;
  _countTasks(todoList: any[]): {
    waiting: number;
    active: number;
    done: number;
    error: number;
    total: number;
  };
  _applyTokenFloor(agent: LiveAgent, db: { input: number; output: number } | undefined): void;
  _enrichAllAgentsStats(): Promise<void>;
  _enrichAgentStats(agentId: string): Promise<void>;
  getAgentStatus(id: string): Promise<any | null>;
  getAllStatuses(
    userId?: string | null,
    role?: string | null,
    userBoardIds?: Set<string>
  ): Promise<any[]>;
  getAgentsByProject(
    projectName: string,
    userId?: string | null,
    role?: string | null,
    userBoardIds?: Set<string>
  ): Promise<any[]>;
  getProjectSummary(userId?: string | null, role?: string | null, userBoardIds?: Set<string>): any;
  getSwarmStatus(
    userId?: string | null,
    role?: string | null,
    userBoardIds?: Set<string>
  ): Promise<any>;
  setStatus(id: string, status: string, detail?: string | null): void;
  _markTaskStopped(t: { id: string; status: string }, stopTimestamp: string): Promise<Task | null>;
  _haltAgentTasks(id: string, stopTimestamp: string): Promise<void>;
  stopAgent(id: string): boolean;
  abortChatTurn(id: string, reason?: string): boolean;
  isTerminalDriven(id: string): boolean;
  startCliTurn(id: string, prompt: string, label: string): Promise<void>;
  isCliTurnActive(id: string, prompt: string): boolean;
  endCliTurn(id: string, prompt: string, opts?: { interrupt?: boolean }): void;
  beginStream(
    agentId: string,
    opts?: { userMessage?: string | null; userMessageId?: string | null }
  ): void;
  appendStreamChunk(agentId: string, chunk: string): void;
  endStream(agentId: string, extra?: Record<string, any>): void;
  errorStream(agentId: string, error: string): void;
  getActiveStream(agentId: string): ActiveStream | null;
  getActiveStreamsForUser(
    userId: string,
    role: string | null,
    userBoardIds: Set<string>
  ): ActiveStream[];

  // ── taskStats.ts ──
  _collectTasks(
    projectFilter?: string | null,
    allowedBoardIds?: Set<string> | null
  ): Promise<any[]>;
  getTaskStats(projectFilter?: string | null, allowedBoardIds?: Set<string> | null): Promise<any>;
  getTaskTimeSeries(
    projectFilter?: string | null,
    days?: number,
    allowedBoardIds?: Set<string> | null
  ): Promise<any>;
  getAgentTimeSeries(
    projectFilter?: string | null,
    days?: number,
    allowedBoardIds?: Set<string> | null
  ): Promise<any>;

  // ── broadcast.ts ──
  broadcastMessage(
    message: string,
    streamCallback: StreamCallback | null,
    agentIdFilter?: Set<string> | null
  ): Promise<any[]>;
  handoff(
    fromId: string,
    toId: string,
    context: string,
    streamCallback?: HandoffCallback
  ): Promise<any>;

  // ── actionLogs.ts ──
  addActionLog(
    agentId: string,
    type: string,
    message: string,
    errorDetail?: string | null
  ): Promise<any | null>;
  clearActionLogs(agentId: string): boolean;
  // `creatorAgentId` is the task's owning agent, which is NULL for a
  // board-level task (added unassigned via MCP). The implementation looks the
  // agent up and returns early when it finds none, so null is accepted here
  // rather than pushed back onto every caller as a narrowing problem.
  // `startMsgIdx` / `startedAt` are undefined when a run fails before the
  // execution window opened (executeRunAgent's catch path): the log entry is
  // still written, with the whole history and no start timestamp.
  // `options.prompt` is the text pasted into a CLI runner's terminal. Such a run
  // writes nothing to conversationHistory, so the entry records that prompt
  // alongside the CLI tail instead of an answer with no question.
  _saveExecutionLog(
    creatorAgentId: string | null,
    taskId: string,
    executorId: string,
    startMsgIdx: number | undefined,
    startedAt: string | undefined,
    success?: boolean,
    actionMode?: string,
    options?: { prompt?: string | null }
  ): Promise<void>;

  // ── agentFeatures.ts ──
  addRagDocument(agentId: string, name: string, content: string): any | null;
  // `unknown` rather than `any`: the RAG document shape has no type yet, and
  // callers only test it for truthiness before sending it back as JSON.
  addRagUrlDocument(agentId: string, name: string, url: string): Promise<unknown>;
  refreshRagUrlDocument(agentId: string, docId: string): Promise<unknown>;
  deleteRagDocument(agentId: string, docId: string): boolean;
  assignSkill(agentId: string, skillId: string): string[] | null;
  removeSkill(agentId: string, skillId: string): boolean;

  // ── conversation.ts ──
  _teardownRuntimeConnections(agentId: string, agent: LiveAgent, logTag: string): Promise<boolean>;
  clearHistory(agentId: string): Promise<boolean>;
  reloadContext(agentId: string): Promise<boolean>;
  restartRuntime(agentId: string): Promise<boolean>;
  // `afterIndex` arrives straight from a route param, so a numeric string is
  // just as valid as a number — the implementation parseInt()s it either way.
  truncateHistory(agentId: string, afterIndex: number | string): any[] | null;
  _switchProjectContext(
    agent: LiveAgent,
    oldProject: string | null,
    newProject: string | null
  ): void;
  buildVoiceInstructions(agentId: string): Promise<string>;

  // ── chat.ts ──
  _releaseChat(id: string, isTopLevel: boolean, status?: 'idle' | null): void;
  _failChat(
    agent: LiveAgent,
    id: string,
    isTopLevel: boolean,
    errMessage: string,
    finalStatus?: 'error' | 'idle'
  ): void;
  // `streamCallback` is optional at the call sites that don't stream (REST
  // POST /agents/:id/message), and the implementation tolerates it missing.
  sendMessage(
    id: string,
    userMessage: string,
    streamCallback?: HandoffCallback,
    delegationDepth?: number,
    messageMeta?: any,
    images?: unknown[] | null
  ): Promise<any>;
  _cleanMarkdown(response: string): string;
  _buildSystemPrompt(
    agent: LiveAgent,
    id: string,
    delegationDepth: number,
    turnSkills?: Awaited<ReturnType<typeof import('./skillLoading.js').skillPrompt>>
  ): Promise<string>;
  buildRunnerInstructions(id: string): Promise<string>;
  _assembleMessages(
    agent: LiveAgent,
    messages: any[],
    systemContent: string,
    userMessage: string,
    delegationDepth: number,
    messageMeta: any,
    streamCallback: any,
    images?: unknown[] | null
  ): Promise<{ managesContext: boolean; isTaskExecution: boolean; activeTaskId: string | null }>;
  _consumeStream(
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
  }>;
  _streamAndContinue(
    agent: LiveAgent,
    id: string,
    messages: any[],
    llmConfig: any,
    streamCallback: any,
    abortController: AbortController,
    activeTaskId?: string | null,
    options?: StreamOptions
  ): Promise<{
    fullResponse: string;
    thinkingBuffer: string;
    finishReason: string | null;
    inputTokens: number;
    outputTokens: number;
    durationMs: number;
    llmCalls: number;
    toolCalls: NativeToolCall[];
  }>;
  _recordLoopMetrics(taskId: string, entry: LoopTurnMetrics): void;
  _processPostResponseActions(
    agent: LiveAgent,
    id: string,
    fullResponse: string,
    delegationDepth: number
  ): Promise<{ earlyReturn?: any }>;

  // ── tools.ts ──
  recordTaskCompletion(
    agentId: string,
    args?: { comment?: string; explicitTaskId?: string; commitsArg?: string; streamCallback?: any }
  ): Promise<{ success: boolean; result: string; isTerminal?: boolean; taskId?: string }>;
  _processToolCalls(
    agentId: string,
    nativeToolCalls: NativeToolCall[],
    streamCallback: any,
    depth?: number,
    signal?: AbortSignal,
    inFlightTrace?: unknown[]
  ): Promise<any[]>;

  // ── parsing.ts ──
  // `boardIds` is required: null means "unscoped" and is for a human admin
  // session only. Agents pass their own scope (lib/agentScope.ts).
  _listAvailableProjects(boardIds: ReadonlySet<string> | null): Promise<string[]>;

  // ── tasks.ts ──
  // `source` describes who created the task ({ type, name }); callers that have
  // nothing to say about it omit it, and the implementation defaults the
  // history entry to 'user'.
  addTask(
    agentId: string | null,
    text: string,
    source?: any,
    initialStatus?: string,
    options?: {
      boardId?: string;
      repoFullName?: string | null;
      repoProvider?: string | null;
      secondaryRepos?: any;
      runnerNode?: string | null;
      runnerHardware?: RunnerHardware | null;
      reasoningEffort?: import('../../schemas/reasoningEffort.js').ReasoningEffort | null;
      dependencies?: import('../../lib/taskDependencies.js').TaskDependency[];
      storagePath?: string | null;
      storageProvider?: string | null;
      skipAutoRefine?: boolean;
      recurrence?: any;
      taskType?: string;
      isManual?: boolean;
      environment?: string | null;
      trustLevel?: TaskTrustLevel | null;
      securityFlags?: SecurityFlag[];
    }
  ): Promise<Task | null>;
  toggleTask(agentId: string, taskId: string): Promise<Task | null>;
  // Same as _saveExecutionLog: `agentId` is the task's owning agent and is
  // null for a board-level task; the lookup no-ops in that case.
  setTaskStatus(
    agentId: string | null,
    taskId: string,
    status: string,
    options?: { skipAutoRefine?: boolean; by?: string | null }
  ): Promise<Task | null>;
  _editTaskField<K extends keyof Task>(
    agentId: string,
    taskId: string,
    field: K,
    value: Task[K],
    options?: { by?: string; applyExtra?: (task: Task) => void }
  ): Promise<Task | null>;
  updateTaskTitle(agentId: string | null, taskId: string, title: string): Promise<Task | null>;
  updateTaskText(agentId: string | null, taskId: string, text: string): Promise<Task | null>;
  updateTaskRepo(
    agentId: string,
    taskId: string,
    repoFullName: string | null,
    repoProvider?: string | null
  ): Promise<Task | null>;
  updateTaskSecondaryRepos(
    agentId: string,
    taskId: string,
    secondaryRepos: any
  ): Promise<Task | null>;
  updateTaskStorage(
    agentId: string,
    taskId: string,
    storagePath: string | null,
    storageProvider?: string | null
  ): Promise<Task | null>;
  updateTaskType(
    agentId: string | null,
    taskId: string,
    taskType: string,
    by?: string
  ): Promise<Task | null>;
  updateTaskRecurrence(agentId: string, taskId: string, recurrence: any): Promise<Task | null>;
  /** Applies a recurrence change to the PASSED task object (mutating it), and
   * returns the rule it created/patched, or null when recurrence is now off. */
  setTaskRecurrence(
    task: RecurrenceTask,
    recurrence: RecurrenceInput | null
  ): Promise<TaskWriteInput | null>;
  _createTemplateFromTask(
    task: RecurrenceTask,
    recurrence: RecurrenceInput | null
  ): Promise<TaskWriteInput | null>;
  _spawnOccurrence(
    template: TaskWriteInput,
    options?: { by?: string; advanceClock?: boolean; skipAutoRefine?: boolean }
  ): Promise<TaskWriteInput | null>;
  _purgeOccurrences(template: TaskWriteInput): Promise<number>;
  _isActiveTaskStatus(status: string): boolean;
  _getFirstColumnStatus(boardId: string): Promise<string>;
  addTaskCommit(
    agentId: string | null,
    taskId: string,
    hash: string,
    message: string,
    meta?: { pushed?: boolean }
  ): Promise<Task | null>;
  removeTaskCommit(agentId: string, taskId: string, hash: string): Promise<Task | null>;
  setTaskAssignee(agentId: string, taskId: string, assigneeId: string): Promise<Task | null>;
  deleteTask(agentId: string | null, taskId: string): Promise<boolean>;
  restoreTask(taskId: string): Promise<Task | null>;
  hardDeleteTask(taskId: string): Promise<boolean>;
  getDeletedTasks(): Promise<Task[]>;
  clearTasks(agentId: string): boolean;
  transferTask(fromAgentId: string, taskId: string, toAgentId: string): Promise<Task | null>;
  executeTask(
    agentId: string,
    taskId: string,
    streamCallback: HandoffCallback,
    user: SessionClaims,
    options?: { status?: string; executorId?: string }
  ): Promise<{ taskId: string; response: null }>;
  executeAllTasks(
    agentId: string,
    streamCallback: HandoffCallback,
    user: SessionClaims
  ): Promise<any[]>;
  startTaskLoop(intervalMs?: number): void;
  _refreshWorkflowManagedStatuses(): void;
  stopTaskLoop(): void;
  _processRecurringTasks(): Promise<void>;
  _processRecurringTemplate(template: TaskWriteInput, now: number): Promise<void>;
  _countBlockingOccurrences(template: TaskWriteInput, now: number): Promise<number>;
  _processNextPendingTasks(): void;
  // `creatorAgentId` is the task's owning agent — null for a board-level task;
  // the implementation only logs it.
  _checkTerminalAuthError(executorId: string): Promise<string | null>;
  _pollTaskVerdict(
    taskId: string,
    taskText: string,
    startStatus: string | undefined,
    options?: { acceptCompletion?: boolean }
  ): Promise<TaskVerdict | null>;
  _waitIntervalOrVerdict(
    taskId: string,
    taskText: string,
    startStatus: string | undefined,
    ms: number,
    onSlice?: (() => Promise<void>) | null
  ): Promise<TaskVerdict | null>;
  _sendPromptStreamed(
    executorId: string,
    executor: LiveAgent,
    prompt: string,
    options?: { terminalDriven?: boolean; label?: string }
  ): Promise<void>;
  _probeCliAuth(
    taskId: string,
    executorId: string,
    executorName: string,
    taskText: string,
    startStatus: string | undefined
  ): Promise<string | null>;
  _immediateIdleRetry(
    taskId: string,
    executorId: string,
    executorName: string,
    taskText: string,
    startStatus: string | undefined
  ): Promise<string | null>;
  _reminderLoop(
    taskId: string,
    executorId: string,
    executorName: string,
    taskText: string,
    startStatus: string | undefined,
    options?: { terminalDriven?: boolean; gitBaselineHead?: string | null }
  ): Promise<string>;
  _awaitExecutionVerdict(
    creatorAgentId: string | null,
    taskId: string,
    executorId: string,
    executorName: string,
    taskText: string,
    options: { terminalDriven: boolean; gitBaselineHead: string | null }
  ): Promise<string>;
  _watchExecutionPhases(
    taskId: string,
    executorId: string,
    executorName: string,
    taskText: string,
    startStatus: string | undefined,
    options: { terminalDriven: boolean; gitBaselineHead: string | null }
  ): Promise<string>;
  _waitForExecutionComplete(
    creatorAgentId: string | null,
    taskId: string,
    executorId: string,
    executorName: string,
    taskText: string,
    options?: any
  ): Promise<string>;
  _resumeActiveTask(
    agentId: string | null,
    agent: LiveAgent | undefined,
    task: Task,
    reserved?: () => void
  ): Promise<void>;
  getTask(taskId: string): Promise<Task | null>;
  saveTaskDirectly(task: Task): any;
  _enqueueAgentTask(agentId: string, taskFn: () => Promise<any>): Promise<any>;
  _resolveTaskRef(idOrPrefix: string): Promise<{ task: Task; agentId: string | null } | null>;
  /** Pops the auth error a CLI runner recorded for this task, if any. */
  _consumeTaskAuthError(taskId: string): string | null;
  /** Drops a stale stop signal so the next run isn't cancelled on arrival. */
  _clearStopSignal(taskId: string): void;
  _clearRunSignals(taskId: string): void;
  _isCliQuiet(executorId: string): Promise<boolean>;
  _cliIdleSeconds(executorId: string): Promise<number | null>;
  _drainCliRun(
    executorId: string,
    executorName: string,
    taskId: string,
    options?: { stopped?: boolean }
  ): Promise<void>;
  _isWorkflowManagedStatus(boardId: string | null, status: string): boolean;
  _isReassigningStatus(boardId: string | null, status: string): boolean;

  // ── workflow.ts ──
  _evaluateCondition(cond: any, task: Task): boolean;
  agentHasActiveTask(agentId: string, excludeTaskId?: string | null): Promise<boolean>;
  _validTransition(t: any): boolean;
  _columnExists(workflow: any, columnId: string): boolean;
  _checkAutoRefine(task: any, options?: { by?: string | null }): void;
  _recheckConditionalTransitions(): void;

  // ── compaction.ts ──
  _compactionThresholds(contextLimit: number): {
    maxRecent: number;
    compactTrigger: number;
    compactReset: number;
    safetyRatio: number;
  };
  _estimateTokens(messages: any[]): number;
  _safeMaxTokens(messages: any[], agent: LiveAgent, llmConfig?: any, schemaTokens?: number): number;
  _isContextExceededError(errMsg: string): boolean;
  _classifyLlmRequestError(
    err: LlmRequestError,
    estimatedInput: number,
    maxTokens: number,
    contextLength: number
  ): LlmRequestError;
  _parseRateLimitReset(text: string): { retryAt: number; resetLabel: string } | null;
  _truncateMessagesToFit(
    messages: any[],
    contextLimit: number,
    reserveOutputTokens?: number
  ): boolean;
  _compactHistory(agent: LiveAgent, keepRecent?: number): Promise<void>;
}

/** Active stream snapshot kept in memory so that reconnecting / late-joining
 * sockets can resume rendering the chunks that already flew by. The buffer is
 * capped to avoid unbounded growth on long-running streams. */
export interface ActiveStream {
  agentId: string;
  startedAt: number;
  project: string | null;
  boardId: string | null;
  buffer: string;
  /** The user message that triggered this stream — used by the frontend to
   * verify the optimistic message it rendered is actually the one being
   * processed. */
  userMessage: string | null;
  userMessageId: string | null;
}

/**
 * The effective LLM settings for one agent: its named llm_configs row when it
 * has one, otherwise the agent's own overrides. Both branches of
 * `resolveLlmConfig` build exactly these keys, so consumers can rely on every
 * one of them being present (empty string / null / false when unresolved)
 * rather than testing for existence.
 */
export interface ResolvedLlmConfig {
  reasoningEffort: import('../../schemas/reasoningEffort.js').ReasoningEffort | null;
  provider: string;
  model: string;
  endpoint: string;
  apiKey: string;
  isReasoning: boolean;
  temperature: number | null;
  managesContext: boolean;
  supportsImages: boolean;
  maxTokens: number;
  /** The LLM config's own budget; the agent's takes precedence (chat.ts). */
  maxToolRounds?: number | null;
  contextLength: number;
  costPerInputToken: number | null;
  costPerOutputToken: number | null;
  configName: string | null;
}

/**
 * Whether two model ids name the same model. CLIs report what the provider
 * echoed back — `claude-sonnet-4-5-20250929`, `anthropic/gpt-5-codex`,
 * `claude-opus-4-1[1m]` — while an LLM config usually holds the bare id, so
 * case, a provider prefix, a context-window tag and a date snapshot suffix
 * are not meaningful differences.
 */
export function sameModelId(a: string | null | undefined, b: string | null | undefined): boolean {
  const normalize = (id: string | null | undefined) =>
    (id || '')
      .trim()
      .toLowerCase()
      .replace(/^.*\//, '')
      .replace(/\[[^\]]*\]$/, '')
      .replace(/-\d{8}$/, '');
  const left = normalize(a);
  return !!left && left === normalize(b);
}

export class AgentManager {
  agents: Map<string, LiveAgent>;
  abortControllers: Map<string, AbortController>;
  _taskQueues: Map<string, Promise<any>>;
  _chatLocks: Map<string, string>;
  _activeStreams: Map<string, ActiveStream>;
  io: any;
  wsEmitter: WsEmitter;
  skillManager: any;
  executionManager: any;
  mcpManager: any;
  codeIndexService: any;
  _updateTimers: Map<string, ReturnType<typeof setTimeout>>;
  _updatePending: Map<string, boolean>;
  _conditionProcessing: Map<string, any>;
  _onEnterRetry: Map<string, { ts: number; count: number }>;
  /** Consecutive "decide produced no decision" attempts, keyed by taskId.
   * Relocated off the task object (Phase 2 of the task-store DB refactor) so the
   * fail-fast guard works for board-level tasks too — they have no in-memory
   * task object to hang the counter on, so it never accumulated. Replica-local
   * and transient: a retry counter that is fine to lose on restart. Purged in
   * _processNextPendingTasks alongside the task signals. */
  _decideNoDecisionCounts: Map<string, number>;
  llmConfigs: Map<string, any>;
  _codeIndexPending: Map<string, Map<string, string | null>>;
  _codeIndexTimers: Map<string, ReturnType<typeof setTimeout>>;
  // Cache fields used in _getLlmConfigsCached
  _llmConfigsCache: any[] | undefined;
  _llmConfigsCacheTime: number | undefined;
  // Task loop fields used in startTaskLoop / stopTaskLoop
  _taskLoopInterval: ReturnType<typeof setInterval> | null | undefined;
  _recurrenceInterval: ReturnType<typeof setInterval> | null | undefined;
  _recurrenceTickRunning?: boolean;
  // Deploy pause gate of the task loop (services/deployPause.ts)
  _deployPauseCheckRunning?: boolean;
  _deployPauseLogged?: boolean;
  _workflowRefreshInterval: ReturnType<typeof setInterval> | null | undefined;
  _loopProcessing: Set<string> | undefined;
  _taskResumeFailures: Map<string, { count: number; lastFailedAt: number }> | undefined;
  _workflowManagedStatuses: Set<string> | undefined;
  /** Last logged content of _workflowManagedStatuses, to log only changes. */
  _workflowManagedStatusesKey: string | undefined;
  _workflowManagedByBoard: Map<string, Set<string>> | undefined;
  _reassigningByBoard: Map<string, Set<string>> | undefined;
  _reassigningStatuses: Set<string> | undefined;
  _staleActionCleanupDone: boolean | undefined;
  _envLockWarned: boolean | undefined;
  _signalPurgeTick: number | undefined;

  constructor(
    io: any,
    skillManager: any,
    executionManager: any,
    mcpManager: any = null,
    codeIndexService: any = null
  ) {
    this.agents = new Map();
    this.abortControllers = new Map();
    this._taskQueues = new Map();
    this._chatLocks = new Map();
    this._activeStreams = new Map();
    this.io = io;
    this.skillManager = skillManager;
    this.executionManager = executionManager;
    this.mcpManager = mcpManager;
    this.codeIndexService = codeIndexService;
    this._updateTimers = new Map();
    this._updatePending = new Map();
    this.wsEmitter = new WsEmitter(
      io,
      this.agents,
      this._sanitizeForList.bind(this),
      this._enrichAgentStats.bind(this)
    );
    this._conditionProcessing = new Map();
    this._onEnterRetry = new Map();
    this._decideNoDecisionCounts = new Map();
    this.llmConfigs = new Map();

    // Debounced code index re-indexation
    this._codeIndexPending = new Map(); // repoId -> Set<filePath>
    this._codeIndexTimers = new Map(); // repoId -> timer
  }

  /** Another API process changed, or deleted, an agent held here: saveAgent has
   * already merged it into the in-memory object (database/agents.ts). */
  _onAgentSync(event: AgentSyncEvent) {
    const agent = this.agents.get(event.agent.id);
    if (agent !== event.agent) return;
    if (event.deleted) {
      this.abortControllers.get(agent.id)?.abort();
      crudMethods._forgetAgent.call(this, agent.id);
      this._emit('agent:deleted', { id: agent.id, ownerId: agent.ownerId || null });
      return;
    }
    if (event.refreshed.includes('mcpAuth')) {
      this.mcpManager?.disconnectAgent(agent.id).catch(() => {});
    }
    // Pushed directly: this runs inside a save, which will store the entry.
    const logs = Array.isArray(agent.actionLogs) ? agent.actionLogs : [];
    agent.actionLogs = logs;
    const report = (message: string) =>
      logs.push({
        id: uuidv4(),
        type: 'warning',
        message,
        error: null,
        taskId: null,
        taskTitle: null,
        timestamp: new Date().toISOString(),
      });
    if (event.conflicts.length > 0) {
      report(`Changed in two API instances at once, conflicts: ${event.conflicts.join(', ')}`);
    }
    if (event.overwritten.length > 0) {
      report(`Conflicts with an older API version: ${event.overwritten.join(', ')}`);
    }
    if (event.refreshed.length > 0) this._emit('agent:updated', this._sanitize(agent));
  }

  async loadFromDatabase() {
    setAgentSyncListener(event => this._onAgentSync(event));
    try {
      const agents = await getAllAgents();
      for (const stored of agents) {
        const agent = toLiveAgent(stored);
        agent.status = 'idle';
        agent.currentTask = null;
        agent.currentThinking = '';
        agent.isVoice = agent.isVoice || false;
        agent.voice = agent.voice || 'alloy';
        agent.ttsEnabled = agent.ttsEnabled || false;
        // A switch interrupted by a restart never finished; older rows may
        // still carry the flag from before it was excluded from persistence.
        agent.projectSwitching = false;
        if (agent.projectChangedAt === undefined) {
          agent.projectChangedAt = agent.project
            ? agent.updatedAt || agent.createdAt || null
            : null;
        }
        // Tasks are no longer cached in memory — the DB is the single source of
        // truth and every reader/mutator goes through the task accessors directly.
        this.agents.set(agent.id, agent);
        reportLoadedConflicts(agent);
      }
      console.log(`📂 Loaded ${agents.length} agents from database`);

      const llmConfigs = await getAllLlmConfigs();
      for (const config of llmConfigs) {
        this.llmConfigs.set(config.id, config);
      }
      console.log(`📂 Loaded ${llmConfigs.length} LLM configurations`);

      // Service restart recovery: stale action_running flag cleanup is deferred
      // to the first task loop tick (see _processNextPendingTasks), so the
      // current environment is known and we don't clear a sibling replica's
      // locks when several deployments share the database.
    } catch (err: any) {
      console.error('Failed to load agents from database:', err.message);
    }
  }

  resolveLlmConfig(agent: Agent): ResolvedLlmConfig {
    if (agent.llmConfigId) {
      const config = this.llmConfigs.get(agent.llmConfigId);
      if (config) {
        return {
          provider: config.provider,
          model: config.model,
          endpoint: config.endpoint || '',
          apiKey: config.apiKey || '',
          isReasoning: config.isReasoning || false,
          reasoningEffort: resolveReasoningEffort(agent.reasoningEffort, config.reasoningEffort),
          temperature: config.temperature ?? null,
          managesContext: config.managesContext || false,
          supportsImages: config.supportsImages || false,
          maxTokens: config.maxOutputTokens || agent.maxTokens || 4096,
          maxToolRounds: config.maxToolRounds ?? null,
          contextLength: config.contextSize || 0,
          costPerInputToken: config.costPerInputToken ?? null,
          costPerOutputToken: config.costPerOutputToken ?? null,
          configName: config.name,
        };
      }
      console.warn(
        `[LLM] Agent ${agent.name} references unknown llmConfigId: ${agent.llmConfigId} — using an empty config`
      );
    }
    return {
      provider: '',
      model: '',
      endpoint: '',
      apiKey: '',
      isReasoning: agent.isReasoning || false,
      reasoningEffort: resolveReasoningEffort(agent.reasoningEffort),
      temperature: agent.temperature ?? null,
      maxTokens: agent.maxTokens || 4096,
      managesContext: false,
      supportsImages: false,
      contextLength: agent.contextLength || 0,
      costPerInputToken: agent.costPerInputToken ?? null,
      costPerOutputToken: agent.costPerOutputToken ?? null,
      configName: null,
    };
  }

  async refreshLlmConfigs() {
    const configs = await getAllLlmConfigs();
    this.llmConfigs.clear();
    for (const config of configs) {
      this.llmConfigs.set(config.id, config);
    }
    for (const agent of this.agents.values()) {
      if (agent.llmConfigId) {
        this._emit('agent:updated', this._sanitize(agent));
      }
    }
  }

  getLlmConfigs() {
    return Array.from(this.llmConfigs.values());
  }

  /**
   * Price a turn from the agent's LLM config (USD per 1M tokens).
   *
   * Resolution order: the agent's resolved config → the config it references
   * by id → any config for the same model → a Sonnet-ish 3/15 default. Split
   * out of _recordUsage so the internal token-usage route (CLI runners report
   * raw token counts, never a price) can bill terminal-driven turns the same
   * way instead of writing $0 rows that make the budget screen read free.
   *
   * `reportedModel` is the model a CLI runner read from its own transcripts —
   * the one the turn actually ran on, which drifts from the configured model
   * after a `/model` in the TUI or for a sub-agent. When it differs, any
   * config declaring a cost for it wins; otherwise the chain above applies.
   */
  _resolveUsageCost(
    agent: LiveAgent,
    inputTokens: number,
    outputTokens: number,
    reportedModel?: string,
    cache: CacheTokens = {}
  ): number {
    const resolved = this.resolveLlmConfig(agent);
    // `inputTokens` includes cached prompt tokens; those are billed at the
    // vendor's cache rates (promptCache.ts) instead of the full input price.
    const rates = cacheRatesFor(resolved.provider, reportedModel || resolved.model);
    const price = (perInput: number, perOutput: number) =>
      priceTokens(inputTokens, outputTokens, perInput, perOutput, cache, rates);
    const configs = this._getLlmConfigsCached();
    if (reportedModel && !sameModelId(reportedModel, resolved.model)) {
      const reported = configs.find(
        c =>
          sameModelId(c.model, reportedModel) &&
          (c.costPerInputToken != null || c.costPerOutputToken != null)
      );
      if (reported) {
        return price(reported.costPerInputToken || 0, reported.costPerOutputToken || 0);
      }
    }
    if (resolved.costPerInputToken != null && resolved.costPerOutputToken != null) {
      return price(resolved.costPerInputToken, resolved.costPerOutputToken);
    }
    const byId = agent.llmConfigId ? configs.find(c => c.id === agent.llmConfigId) : undefined;
    const model = resolved.model || 'unknown';
    const candidate =
      byId && (byId.costPerInputToken != null || byId.costPerOutputToken != null)
        ? byId
        : configs.find(
            c => c.model === model && (c.costPerInputToken != null || c.costPerOutputToken != null)
          );
    if (candidate) {
      return price(candidate.costPerInputToken || 0, candidate.costPerOutputToken || 0);
    }
    return price(3, 15);
  }

  _recordUsage(
    agent: LiveAgent,
    inputTokens: number,
    outputTokens: number,
    contextTokens: number = 0,
    cache: CacheTokens = {}
  ) {
    if (!inputTokens && !outputTokens) return;
    const resolved = this.resolveLlmConfig(agent);
    try {
      recordTokenUsage(
        agent.id,
        agent.name,
        resolved.configName || resolved.provider || 'unknown',
        resolved.model || 'unknown',
        inputTokens,
        outputTokens,
        this._resolveUsageCost(agent, inputTokens, outputTokens, undefined, cache),
        agent.ownerId || null,
        contextTokens,
        null,
        cache
      );
    } catch (err: any) {
      console.warn('Failed to record token usage:', err.message);
    }
  }

  _recordUsageDirect(
    agent: LiveAgent,
    inputTokens: number,
    outputTokens: number,
    costUsd: number,
    contextTokens: number = 0,
    cache: CacheTokens = {}
  ) {
    // Record usage with the actual cost reported by the provider (e.g. Claude Paid Plan via coder-service).
    // This bypasses the token-based cost calculation used by _recordUsage.
    const userId = agent.ownerId || null;
    const resolved = this.resolveLlmConfig(agent);
    const provider = resolved.configName || resolved.provider || 'unknown';
    const model = resolved.model || 'unknown';
    try {
      recordTokenUsage(
        agent.id,
        agent.name,
        provider,
        model,
        inputTokens,
        outputTokens,
        costUsd,
        userId,
        contextTokens,
        null,
        cache
      );
    } catch (err: any) {
      console.warn('Failed to record direct token usage:', err.message);
    }
  }

  _getLlmConfigsCached() {
    if (this._llmConfigsCache && Date.now() - (this._llmConfigsCacheTime as number) < 60000) {
      return this._llmConfigsCache;
    }
    this._llmConfigsCache = this.getLlmConfigs();
    this._llmConfigsCacheTime = Date.now();
    return this._llmConfigsCache;
  }

  // ─── Utility methods ────────────────────────────────────────────────

  _sanitize(agent: LiveAgent) {
    const { mcpAuth, credentials, ...rest } = agent;
    const sanitizedMcpAuth: Record<string, any> = {};
    if (mcpAuth && typeof mcpAuth === 'object') {
      for (const [serverId, conf] of Object.entries(mcpAuth)) {
        sanitizedMcpAuth[serverId] = { hasApiKey: !!(conf as any)?.apiKey };
      }
    }
    const sanitizedCredentials: Record<string, { hasValue: boolean }> = {};
    if (credentials && typeof credentials === 'object') {
      for (const [name, value] of Object.entries(credentials)) {
        sanitizedCredentials[name] = { hasValue: !!value };
      }
    }
    const sanitized: any = {
      ...rest,
      mcpAuth: sanitizedMcpAuth,
      credentials: sanitizedCredentials,
    };
    // The agents view renders per-agent task counts. `agent.tasks` is a cached
    // snapshot refreshed by _enrichAgentStats/_enrichAllAgentsStats on the emit
    // paths; default it so the shape is stable before the first refresh.
    sanitized.tasks = agent.tasks || { waiting: 0, active: 0, done: 0, error: 0, total: 0 };
    if (agent.llmConfigId) {
      const config = this.llmConfigs.get(agent.llmConfigId);
      if (config) {
        sanitized.provider = config.provider;
        sanitized.model = config.model;
        sanitized.supportsImages = config.supportsImages || false;
      }
    }
    return sanitized;
  }

  _projectSanitizedAgent(agent: LiveAgent, projection: FieldProjection | null | undefined) {
    const sanitized = this._sanitize(agent);
    return projection ? projectObject(sanitized, projection, ['id']) : sanitized;
  }

  _sanitizeForList(agent: LiveAgent) {
    return this._projectSanitizedAgent(agent, defaultAgentListProjection());
  }

  _emit(event: string, data: any) {
    this.wsEmitter.emit(event, data);
  }

  _emitToBoard(event: string, data: any) {
    this.wsEmitter.emit(event, data);
  }

  _flushAgentUpdate(agentId: string) {
    this.wsEmitter.flush(agentId);
  }

  // ─── Stream cache: lets reconnecting / late-joining sockets resume ──────
  /** Begin a streaming response for an agent. Tracks an in-memory buffer of
   * chunks so that any socket that joins (or reconnects) while the stream is
   * in flight can resume from where it is via REQ_STREAM_STATE / STREAM_RESUME.
   * Always emits STREAM_START to the agent's board room. */
  beginStream(
    agentId: string,
    opts: { userMessage?: string | null; userMessageId?: string | null } = {}
  ) {
    const agent = this.agents.get(agentId);
    const stream: ActiveStream = {
      agentId,
      startedAt: Date.now(),
      project: agent?.project || null,
      boardId: agent?.boardId || null,
      buffer: '',
      userMessage: opts.userMessage ?? null,
      userMessageId: opts.userMessageId ?? null,
    };
    this._activeStreams.set(agentId, stream);
    this.wsEmitter.streamStart(agentId, {
      startedAt: stream.startedAt,
      userMessageId: stream.userMessageId,
    });
  }

  /** Append a chunk to the active stream buffer and broadcast it. Safe to
   * call even if no stream was registered (still emits, just doesn't cache). */
  appendStreamChunk(agentId: string, chunk: string) {
    const stream = this._activeStreams.get(agentId);
    if (stream) {
      stream.buffer += chunk;
      // Cap buffer at ~200KB to bound memory. Reconnecting clients then see
      // the tail of the response — better than losing the full state.
      const MAX_BUFFER = 200_000;
      if (stream.buffer.length > MAX_BUFFER) {
        stream.buffer = '…' + stream.buffer.slice(-(MAX_BUFFER - 1));
      }
    }
    this.wsEmitter.streamChunk(agentId, chunk);
  }

  /** Mark the stream as ended, drop the cache, and emit STREAM_END. */
  endStream(agentId: string, extra?: Record<string, any>) {
    this._activeStreams.delete(agentId);
    this.wsEmitter.streamEnd(agentId, extra);
  }

  /** Mark the stream as errored, drop the cache, and emit STREAM_ERROR. */
  errorStream(agentId: string, error: string) {
    this._activeStreams.delete(agentId);
    this.wsEmitter.streamError(agentId, error);
  }

  /** Return the live snapshot (with accumulated buffer) for an agent, or null. */
  getActiveStream(agentId: string): ActiveStream | null {
    return this._activeStreams.get(agentId) || null;
  }

  /** Return active stream snapshots for the agents accessible to a user. */
  getActiveStreamsForUser(
    userId: string,
    role: string | null,
    userBoardIds: Set<string>
  ): ActiveStream[] {
    const accessible = this._agentsForUser(userId, role, userBoardIds);
    const accessibleIds = new Set(accessible.map(a => a.id));
    const out: ActiveStream[] = [];
    for (const [id, stream] of this._activeStreams) {
      if (accessibleIds.has(id)) out.push(stream);
    }
    return out;
  }

  /**
   * DB-backed resolution of a task by id or unique id prefix. Returns
   * `{ task, agentId }` (agentId is the task's OWNER — null for board-level
   * tasks created unassigned via MCP add_task / external API) or null. The DB
   * is the single source of truth, so this is a thin wrapper over the
   * prefix-capable accessor, resolving tasks regardless of owner.
   */
  async _resolveTaskRef(
    idOrPrefix: string
  ): Promise<{ task: Task; agentId: string | null } | null> {
    const dbTask = await getTaskByIdPrefix(idOrPrefix);
    if (!dbTask) return null;
    return { task: dbTask, agentId: dbTask.agentId ?? null };
  }

  _randomColor() {
    const colors = [
      '#6366f1',
      '#8b5cf6',
      '#ec4899',
      '#ef4444',
      '#f97316',
      '#eab308',
      '#22c55e',
      '#14b8a6',
      '#06b6d4',
      '#3b82f6',
    ];
    return colors[Math.floor(Math.random() * colors.length)];
  }

  /**
   * Schedule a debounced code index update for a modified file.
   * Groups multiple rapid modifications (< 3s) into a single re-index operation.
   * @param {string} projectName - The project containing the modified file
   * @param {string} relativePath - File path relative to project root
   * @param {string} [content] - The new file content (avoids re-reading from disk)
   */
  scheduleCodeIndexUpdate(projectName: string, relativePath: string, content?: string) {
    if (!this.codeIndexService || !projectName || !relativePath) return;

    const key = projectName.toLowerCase();
    if (!this._codeIndexPending.has(key)) {
      this._codeIndexPending.set(key, new Map());
    }
    this._codeIndexPending.get(key)!.set(relativePath, content ?? null);

    // Clear existing timer for this project (debounce)
    if (this._codeIndexTimers.has(key)) {
      clearTimeout(this._codeIndexTimers.get(key)!);
    }

    // Set new timer — flush after 3 seconds of inactivity
    const timer = setTimeout(() => {
      this._codeIndexTimers.delete(key);
      this._flushCodeIndexUpdate(key);
    }, 3000);
    this._codeIndexTimers.set(key, timer);
  }

  async _flushCodeIndexUpdate(projectKey: string) {
    const pendingFiles = this._codeIndexPending.get(projectKey);
    this._codeIndexPending.delete(projectKey);
    if (!pendingFiles || pendingFiles.size === 0 || !this.codeIndexService) return;

    try {
      const repos = await this.codeIndexService.findReposByProject(projectKey);
      if (repos.length === 0) {
        console.log(
          `📇 [CodeIndex] No indexed repo found for project "${projectKey}" — skipping update`
        );
        return;
      }

      const fileEntries = Array.from(pendingFiles.entries()).map(([filePath, content]) => ({
        path: filePath,
        ...(content !== null ? { content } : {}),
      }));

      for (const repo of repos) {
        const result = await this.codeIndexService.updateFiles(repo.id, fileEntries);
        console.log(
          `📇 [CodeIndex] Updated index "${repo.name}" (${repo.id}): +${result.added} ~${result.updated} -${result.removed} files`
        );
      }
    } catch (err: any) {
      console.error(`📇 [CodeIndex] Failed to update index for "${projectKey}":`, err.message);
    }
  }

  static formatDuration(ms: number | null | undefined) {
    if (!ms || ms < 0) return 'n/a';
    const seconds = Math.floor(ms / 1000);
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    const remainingMinutes = minutes % 60;
    if (hours < 24) return `${hours}h ${remainingMinutes}m`;
    const days = Math.floor(hours / 24);
    const remainingHours = hours % 24;
    return `${days}d ${remainingHours}h`;
  }
}

// ─── Apply mixins to prototype ───────────────────────────────────────
// `satisfies` ties the mixins to the interface above: a method missing from it,
// or implemented with another signature, does not compile.
const mixins = {
  ...lifecycleMethods,
  ...chatMethods,
  ...toolsMethods,
  ...parsingMethods,
  ...tasksMethods,
  ...workflowMethods,
  ...compactionMethods,
} satisfies Partial<AgentManager>;
Object.assign(AgentManager.prototype, mixins);
