// ── Task and its sub-shapes ─────────────────────────────────────────────────
//
// `Task` describes ONE producer: rowToTask (api/src/services/database/tasks.ts:56),
// the SQL row → JSON mapper behind GET /tasks. The mapper is the authority: where
// it writes `|| undefined` the KEY IS DROPPED from the JSON (optional), where it
// writes a raw passthrough the key is present and may be null (nullable). The two
// are not the same and this file keeps them apart field by field.
//
// A `task:updated` SOCKET FRAME IS NOT A `Task`, and no amount of prose makes it
// one. Two independent reasons, both verified against the emitters:
//
//  1. The frame emitted right after creation carries the raw in-memory `newTask`
//     (api/src/services/agentManager/tasks.ts:172-222). That object is built by
//     hand and never round-trips through rowToTask, so it has NO updatedAt, no
//     commits, no title, no project/projectId, no repoHtmlUrl, no assignee and no
//     actionRunning.
//  2. Half of the other emit paths send the MUTATED task object rather than a
//     re-read row, and they write EXPLICIT NULLS where rowToTask normalises to
//     undefined. The most frequent path of all — a column drag — goes through
//     clearExecutionOnMove (api/src/services/taskMutations.ts:98-99), which sets
//     `task.startedAt = null; task.executionStatus = null;` and, under `full`,
//     `task.completedActionIdx = null` (:105).
//
// So the frame is DECLARED, not described: see TaskSocketPayload and
// TaskCreatedEvent at the bottom of this file. Nothing changes until a consumer
// adopts them — TasksBoard does not import this module yet. Once its socket
// state is typed with them, its two ways of mixing a frame into its Task[] stop
// type-checking: `return [...prev, task]` (TasksBoard.tsx:284) and
// `updated[idx] = { ...existing, ...task }` (:297). Both launder a frame into a
// `Task` in one expression today.
//
// (Not, note, the Date.parse calls: TasksBoard.tsx:294-295 and :212-213 all read
// `x.updatedAt ? Date.parse(x.updatedAt) : 0`, which narrows correctly and is
// already safe. The unsound step is the assignment, not the parse.)
//
// On the OPEN-VALUE-SPACE rule applied to the unions below, see index.ts.

import type { RunnerHardware } from './runnerHardware';
import type { StoredAgentMode, TaskStatus } from './board';
import type { ConversationMessageType, ConversationRole, MessageToolResult } from './agent';

/**
 * RULE 2 (see index.ts). Enforced ONLY on the LLM set_type path
 * (SET_TYPE_VALID_TYPES, api/src/services/workflow/actionExecutor.ts:992) and
 * mirrored by the frontend TASK_TYPES. PUT /tasks/:id accepts ANY string <= 50
 * chars (`taskType: optionalString(50)`, api/src/schemas/tasks.ts:18), so an
 * off-union value is genuinely storable — and the lookup-map-with-fallback rule 2
 * asks for is already there: `TASK_TYPE_MAP[task.taskType] &&` (TaskCard.tsx:444).
 * The union is the product contract; the tail is what is storable.
 */
export type TaskType =
  'bug' | 'feature' | 'technical' | 'improvement' | 'documentation' | 'other' | (string & {});

/**
 * RULE 2. No API-side producer ever writes a priority — it comes straight from
 * the client and the API only length-caps it at 50 chars
 * (api/src/schemas/tasks.ts:19). The union is the frontend PRIORITIES list
 * (taskConstants.ts:247-275), which every renderer keys on through PRIORITY_MAP
 * (:278).
 */
export type TaskPriority = 'critical' | 'high' | 'medium' | 'low' | (string & {});

/**
 * Closed set: 'watching' and 'stopped'; everything else clears the column to
 * NULL (api/src/services/agentManager/status.ts:44).
 */
export type TaskExecutionStatus = 'watching' | 'stopped';

/**
 * RULE 2. Provenance of a task. NOT validated server-side — POST /agents/:id/tasks
 * does `const resolvedSource = source || {...}` straight off the body
 * (api/src/routes/agents.ts:397) and addTask stores the caller's object verbatim
 * (agentManager/tasks.ts:184) — but the union below is the exhaustive set of
 * literals across every call site in api/src.
 *
 * The lookup-map-with-fallback rule 2 asks for is SOURCE_META
 * (taskConstants.ts:145), read as `SOURCE_META[task.source.type] || SOURCE_META.api`
 * (TaskCard.tsx:53). Beware it has no entry for 'auto' or 'transfer' (they fall
 * back to the 'API' badge) and defines two dead entries, 'agent' and 'recurrence',
 * that no producer ever writes.
 */
export type TaskSourceType =
  'user' | 'website' | 'api' | 'mcp' | 'auto' | 'transfer' | (string & {});

/**
 * RULE 2. Not validated by the API at all (`recurrence: z.any().optional()`,
 * api/src/schemas/tasks.ts:23); the union comes from the only writer,
 * RECURRENCE_PERIODS (taskConstants.ts:215). The fallback rule 2 asks for is
 * recurrenceLabel (taskConstants.ts:240-242), which returns the RAW value for an
 * unknown period.
 */
export type TaskRecurrencePeriod =
  'hourly' | 'every6h' | 'every12h' | 'daily' | 'weekly' | 'monthly' | 'custom' | (string & {});

/**
 * RULE 1 (closed union): `history` is not a field of updateTaskSchema
 * (api/src/schemas/tasks.ts:11-42), so no client can write one — api/src is the
 * only producer. Genuinely ABSENT for a plain status transition, which is why it
 * is optional rather than a required union.
 */
export type TaskHistoryEntryType =
  | 'decision'
  | 'edit'
  | 'reassign'
  | 'execution'
  | 'error'
  | 'stopped'
  | 'restored'
  | 'board_move'
  | 'workflow_column_rename'
  // POST /api/tasks/:id/approve — a person let agents work on an external task.
  | 'trust_approved'
  // A comment was added to the thread (api/src/services/taskMutations.ts
  // recordTaskComment). `newValue` carries a preview, `commentId` the comment.
  | 'comment'
  // One native (sandbox) agent turn's indicators, written by
  // api/src/services/agentManager/chat.ts. Not shown in the timeline: the Costs
  // tab reads them through GET /tasks/:id/loop-metrics (TaskLoopMetrics).
  | 'loop-metrics'
  // Column auto-retry (api/src/services/workflow/columnAutoRetry.ts): the column's
  // flow was re-run automatically (`retry` = its 1-based number), or re-run with
  // the column's escalation instruction.
  | 'auto_retry'
  | 'auto_retry_escalation';

/**
 * One git commit linked to a task, as pushed into task.commits.
 * Produced by api/src/services/agentManager/tasks.ts:658.
 */
export interface TaskCommit {
  /** May be a SHORT (7-char) or a full 40-char hash: addTaskCommit dedupes by
   *  prefix and upgrades a short hash in place when the full one later arrives.
   *  Consumers slice it defensively. */
  hash: string;
  /** Never null, but can be the empty string. Truncated to 200 chars on
   *  detection. */
  message: string;
  /** ISO 8601 — the LINK time, not the commit's author date. */
  date: string;
  /** Conditionally spread, so the key is genuinely ABSENT unless the git
   *  reconcile path supplied it. TaskTimeline correctly tests `=== false`
   *  rather than falsiness. */
  pushed?: boolean;
}

/**
 * A Google Drive / OneDrive item written by an agent while it ran the task
 * (api/src/services/taskStorageChanges.ts). One entry per item: repeated writes
 * fold into it (latest action and time, `count`).
 */
export interface TaskStorageChange {
  provider: 'gdrive' | 'onedrive';
  action: 'created' | 'updated' | 'deleted' | 'folder_created';
  /** Drive path when known ("/Documents/report.txt"), else the item name. */
  path: string;
  name: string;
  itemId?: string | null;
  /** Link to open the item in Drive/OneDrive — absent for deletions. */
  webUrl?: string | null;
  agentId?: string | null;
  /** ISO 8601 time of the latest write. */
  at: string;
  count: number;
}

/** Who wrote a TaskComment. */
export type TaskCommentAuthorType = 'agent' | 'user' | 'system';

/**
 * One entry of task.comments — the discussion thread kept SEPARATE from the
 * description (`text`). Produced by api/src/lib/taskComments.ts
 * createTaskComment; agents write one through update_task's `comment`, users
 * through POST /api/tasks/:id/comments.
 */
/**
 * A file attached to a task (api/src/lib/taskAttachments.ts). Metadata only:
 * the bytes are fetched through taskAttachmentUrl. Copied onto the runner
 * before each run and listed in the agent's prompt.
 */
export interface TaskAttachment {
  id: string;
  taskId: string;
  /** Sanitized and unique within the task ("a.pdf", "a (2).pdf"). */
  filename: string;
  mimeType: string;
  /** Bytes; at most MAX_ATTACHMENT_BYTES. */
  size: number;
  sha256: string;
  uploadedBy: string | null;
  uploadedByName: string | null;
  /** ISO 8601. */
  createdAt: string | null;
}

export interface TaskComment {
  id: string;
  /** Agent name or username. */
  author: string;
  authorType: TaskCommentAuthorType;
  /** Agent id or user id when known. */
  authorId?: string | null;
  /** Markdown body. */
  text: string;
  /** ISO 8601. */
  at: string;
}

/**
 * One agent's share of a task's cost — GET /tasks/:id/costs.
 * Produced by api/src/services/taskCosts.ts buildTaskCostSummary.
 */
export interface TaskCostAgent {
  /** Null when the agent only appears in execution history (no usage row). */
  agentId: string | null;
  agentName: string;
  inputTokens: number;
  outputTokens: number;
  contextTokens: number;
  /** Part of inputTokens read from the provider's prompt cache. */
  cacheReadTokens: number;
  /** Part of inputTokens written to the provider's prompt cache. */
  cacheCreationTokens: number;
  /** In the configured currency (Settings.currency is a symbol, not a rate).
   *  Cached input tokens are already billed at the provider's cache rates. */
  cost: number;
  requests: number;
  /** Summed duration of the agent's completed runs, in milliseconds. */
  timeMs: number;
  runs: number;
  /** Some usage was matched by execution window (recorded before per-task
   *  attribution existed) rather than tagged with the task. */
  estimated: boolean;
}

export interface TaskCostSummary {
  totals: Omit<TaskCostAgent, 'agentId' | 'agentName'>;
  byAgent: TaskCostAgent[];
  /** An action is running: its time is not counted until the run ends. */
  running: boolean;
}

/** Totals for one tool name in the native agentic loop. */
export interface TaskLoopToolStats {
  name: string;
  calls: number;
  /** `success: false` or a non-zero exit code. */
  failures: number;
  totalMs: number;
  maxMs: number;
  avgMs: number;
  /** 0..1 */
  errorRate: number;
  outputChars: number;
  truncated: number;
}

/** One measured tool call of a native turn. */
export interface TaskLoopToolCall {
  name: string;
  durationMs: number;
  success: boolean;
  exitCode: number | null;
  outputChars: number;
  sentChars: number;
  truncated: boolean;
}

/** One native agent turn (a `loop-metrics` history entry). */
export interface TaskLoopTurn {
  at: string;
  by: string;
  agentId: string;
  reminder: boolean;
  outcome: 'ok' | 'tool-budget' | 'error';
  durationMs: number;
  llmCalls: number;
  toolRounds: number;
  inputTokens: number;
  outputTokens: number;
  toolCallCount: number;
  calls: TaskLoopToolCall[];
  callsOmitted: number;
  toolContextShare: number;
  peakToolContextShare: number;
  /** AGENT_LOOP_V2_LOT{n} flags active when recorded; [] = baseline. */
  lots: number[];
}

/**
 * Native agentic loop indicators for a task — GET /tasks/:id/loop-metrics.
 * Produced by api/src/services/agentManager/loopMetrics.ts summarizeLoopMetrics.
 */
export interface TaskLoopMetrics {
  turns: number;
  reminders: number;
  llmCalls: number;
  toolRounds: number;
  toolCalls: number;
  failedToolCalls: number;
  truncatedToolCalls: number;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
  avgToolContextShare: number;
  peakToolContextShare: number;
  toolBudgetHits: number;
  errorTurns: number;
  /** Loop guard re-framing messages / turns it ended (absent from older APIs). */
  loopNudges?: number;
  loopStops?: number;
  byTool: TaskLoopToolStats[];
  lots: number[][];
  firstAt: string | null;
  lastAt: string | null;
  turnsDetail: TaskLoopTurn[];
}

/**
 * An extra repo cloned alongside the primary one at run time.
 * Produced by api/src/services/taskRepos.ts:66 (normalizeSecondaryRepos is the
 * single gate on every write path, so both fields are always well-formed).
 */
export interface TaskSecondaryRepo {
  /** Defaults to 'github' when the input omits it. */
  provider: string;
  /** Always a well-formed 'owner/repo'; malformed entries, duplicates and the
   *  primary repo are dropped, and the list is capped at 10. */
  fullName: string;
}

/**
 * Who may have written a task's text (api/src/lib/taskTrust.ts). Closed union,
 * rule 1(b): api/src is the only writer and no update schema accepts it.
 *   'untrusted' — created through an insert API key (webhook, integration, the
 *                 public contact form); no agent works on it until approved.
 *   'approved'  — external and approved by a human; still runs confined.
 * A task written inside the tenant carries null.
 */
export type TaskTrustLevel = 'untrusted' | 'approved';

/**
 * One prompt-injection signal recorded when external text arrived. A signal for
 * the approver, not a verdict. Produced by api/src/lib/taskTrust.ts
 * scanForInjection.
 */
export interface TaskSecurityFlag {
  /** Stable id: instruction_override, role_marker, secret_exfiltration, url, … */
  code: string;
  severity: 'high' | 'medium' | 'low';
  label: string;
  /** The matched text, truncated. */
  excerpt?: string;
}

/**
 * Provenance stamp recorded once at task creation.
 * Produced by api/src/services/agentManager/tasks.ts:184 (the caller's object is
 * stored verbatim).
 */
export interface TaskSource {
  type: TaskSourceType;
  /** `req.user?.username || undefined` → the key can be absent even on a 'user'
   *  source. Also set for 'website' and 'transfer'. */
  name?: string;
  /** Only present on a 'transfer' source — the id of the agent the task came
   *  from. */
  id?: string;
  /** Only present on an 'auto' source; the sole observed value is
   *  'commit-link'. */
  reason?: string;
}

/**
 * The schedule of a recurring RULE. Produced by buildRecurrenceConfig
 * (api/src/services/taskRecurrence.ts).
 *
 * Only a rule (`Task.isTemplate`) ever carries one — a card never does. A card
 * that belongs to a rule points at it through `templateId` instead.
 */
export interface TaskRecurrence {
  /** Every current writer sets it literally to true; typed boolean only because
   *  legacy rows could still carry false. */
  enabled: boolean;
  period: TaskRecurrencePeriod;
  /** Defaults to 1440. Only meaningful when period === 'custom'. */
  intervalMinutes: number;
  /** The column each run starts in. */
  originalStatus: TaskStatus;
  /** Days a FINISHED run is kept before it is deleted. NULLABLE, and null means
   *  "keep everything". normalizeRetention maps null/0/''/false/NaN/<=0 to null
   *  and clamps to 3650. */
  historyRetentionDays: number | null;
  /** How many finished runs to keep, newest first. null = unlimited. */
  keepLastOccurrences?: number | null;
  /** What to do when a run is due while the previous one is unfinished:
   *  'skip' (default) drops the cycle, 'spawn' starts it anyway. */
  onOverlap?: 'skip' | 'spawn';
  /** ISO 8601 reference timestamp for the next run, rewritten each cycle. */
  lastResetAt: string;
  /** Monotonic run counter — the source of `occurrenceSeq`. */
  occurrenceCount?: number;
  lastOccurrenceId?: string | null;
}

/**
 * One conversation turn or CLI completion note captured in an 'execution' entry.
 * Produced by api/src/services/agentManager/actionLogs.ts:95-104.
 *
 * This really IS a projection of ConversationMessage, not a look-alike: the
 * producer maps `executor.conversationHistory.slice(startMsgIdx)` and copies
 * `m.type` and `m.toolResults` BY REFERENCE (actionLogs.ts:101-102). So the
 * element types are imported from './agent' rather than re-guessed here — the
 * three fields below are the same values ConversationMessage declares, and the
 * only differences are which keys survive the copy.
 */
export interface TaskExecutionMessage {
  role: ConversationRole;
  /** `m.content || ''` — never null, possibly empty. */
  content: string;
  /** Raw passthrough with no fallback: every current writer sets it, but an
   *  undefined value makes JSON drop the key. Contrast ConversationMessage.timestamp,
   *  which is required. */
  timestamp?: string;
  /** `if (m.type) entry.type = m.type` — conditionally copied, so the key is
   *  absent on a plain turn. HistoryDetailModal tests `=== 'tool-result'`. */
  type?: ConversationMessageType;
  /** `if (m.toolResults) entry.toolResults = m.toolResults` — the SAME array
   *  object ConversationMessage carries, so the element type is MessageToolResult.
   *  (The only consumer reads `tr.success !== false`, which this satisfies.) */
  toolResults?: MessageToolResult[];
}

/**
 * One append-only audit entry in task.history — a status move, a field edit, an
 * execution log, an error, a stop, a restore, or a board move.
 * Produced by ~15 sites; the canonical status-move shape is
 * api/src/services/agentManager/tasks.ts:194.
 *
 * This is a WIDE OPTIONAL BAG rather than a discriminated union, and deliberately
 * so: `type` is absent on plain status transitions, and the two 'board_move'
 * producers emit two mutually incompatible key sets (fromBoard/toBoard from the
 * HTTP path, oldBoardId/newBoardId from the MCP path).
 */
export interface TaskHistoryEntry {
  type?: TaskHistoryEntryType;
  /** Typed decision audit, without task content or provider credentials. */
  llmConfigId?: string;
  choice?: string;
  confidence?: number;
  probability?: number;
  threshold?: number;
  fallback?: boolean;
  target?: string | null;
  usage?: { input_tokens: number; output_tokens: number };
  /** ISO 8601; set by every producer. The timeline sorts on it. */
  at: string;
  /** Actor LABEL, not an id: 'user', a username, an agent NAME, 'workflow',
   *  'mcp' or 'recurrence'. */
  by: string;
  /** The status AFTER the change. Optional because the 'execution' producer
   *  omits it entirely. */
  status?: TaskStatus;
  /** Previous status. NULLABLE on the already-errored branch, where it is
   *  written as `task.errorFromStatus || null`. */
  from?: TaskStatus | null;
  /** Two meanings: the NEW assignee id on a 'reassign' entry, or literal null on
   *  a status move that unassigned. */
  assignee?: string | null;
  /** Only emitted alongside `assignee: null` when a status move dropped an
   *  assignee. */
  previousAssignee?: string;
  /** Single-field 'edit' entries (the agentManager / MCP paths). Seen values:
   *  'taskType', 'text', 'secondaryRepos', 'repoFullName', 'storagePath'. */
  field?: string;
  /** `task[field] || null` — key present with a null value on the single-field
   *  edit path. `unknown` because the value is whatever the edited field held
   *  (string, TaskSecondaryRepo[], …); the consumer already branches on
   *  `typeof === 'string'`. */
  oldValue?: unknown;
  /** `value ?? null` — same shape as oldValue. */
  newValue?: unknown;
  /** An array of field-NAME STRINGS (a copy of editedFields, declared
   *  `const editedFields: string[] = []`). BOTH frontend consumers currently
   *  treat the elements as objects with .field/.oldValue/.newValue — that is the
   *  bug this type exists to surface. */
  fields?: string[];
  /** 'comment' entries only: the id of the TaskComment added. */
  commentId?: string;
  /** Only set (to literal true) on POST /tasks/bulk-move. */
  bulk?: boolean;
  // 'board_move', HTTP producer (api/src/services/taskMutations.ts:208-211).
  fromBoard?: string | null;
  toBoard?: string | null;
  fromBoardName?: string | null;
  toBoardName?: string | null;
  // 'board_move', MCP producer (api/src/services/agentManager/tools/handlers.ts:351).
  // Same discriminant, incompatible key set. Neither pair is rendered today.
  oldBoardId?: string | null;
  newBoardId?: string;
  /** 'execution' entries only; defaults to 'decide'. Historical rows can carry
   *  the removed 'execute' mode, which is why MODE_LABELS still maps it — and an
   *  unvalidated one, which is why this is StoredAgentMode and not the closed
   *  union. Same value space as `actionMode` below. */
  mode?: StoredAgentMode;
  /** 'execution' entries only; used with `at` to compute the run duration. */
  startedAt?: string;
  /** 'execution' entries only. */
  success?: boolean;
  /** 'execution' entries only — the executor's conversationHistory slice,
   *  or completion notes submitted by the CLI agent during this run. */
  messages?: TaskExecutionMessage[];
  /** Plain-text CLI tail captured when no conversation or completion note exists. */
  terminalOutput?: string;
  /** 'error' entries only; `message || 'Unknown error'`, so never empty. */
  error?: string;
  /** 'error' entries only, and only when the caller supplied a mode. Fed by the
   *  same variable as `mode` above, so it carries the same type. */
  actionMode?: StoredAgentMode;
  /** 'error' entries only, conditionally added. */
  actionIndex?: number;
  /** 'error' entries only, conditionally added. */
  agentName?: string;
}

/** Mirrors api/src/lib/taskDependencies.ts TaskDependency. */
export interface TaskDependency {
  /** The task depended on. */
  taskId: string;
  /** Column that task must have reached (that column or a later one). */
  requiredStatus: TaskStatus;
  /** Column of the blocked task the dependency applies to; null = every column. */
  appliesTo: TaskStatus | null;
}

/**
 * The kanban task payload — produced by rowToTask
 * (api/src/services/database/tasks.ts:56) and consumed by the whole tasks board.
 *
 * This shape is the GET /tasks body and nothing else. A `task:updated` socket
 * frame is NOT one of these: use TaskSocketPayload (or TaskCreatedEvent) for
 * anything that arrives over the socket, and see the head of this file for why.
 */
export interface Task {
  id: string;
  /** Raw passthrough with NO fallback. NULL for board-level tasks created
   *  unassigned via MCP add_task. Both consumers (a React key and the agent
   *  filter) tolerate null. */
  agentId: string | null;
  /** `row.text || ''` — never null. */
  text: string;
  /** `|| undefined` → the key is DROPPED from the JSON when the column is NULL. */
  title?: string;
  status: TaskStatus;
  boardId: string | null;
  /** Derived read-only from the LEFT JOIN boards → projects. */
  projectId: string | null;
  /** The project NAME (p.name), not an id. */
  project: string | null;
  /** Open string; 'github' is the only value any writer defaults to. */
  repoProvider: string | null;
  /** Validated as /^[\w.-]+\/[\w.-]+$/ on write. */
  repoFullName: string | null;
  /** Computed, never stored — and it hardcodes https://github.com/ regardless of
   *  repoProvider. */
  repoHtmlUrl: string | null;
  /** `Array.isArray(...) ? ... : []` — always an array, never null. */
  secondaryRepos: TaskSecondaryRepo[];
  /** Open string; 'onedrive' is the only default written. */
  storageProvider: string | null;
  /** Trimmed and capped at 500 chars. */
  runnerNode?: string | null;
  runnerHardware?: RunnerHardware | null;
  reasoningEffort?: import('./reasoningEffort').ReasoningEffort | null;
  storagePath: string | null;
  /** Tasks of the same board this one waits for — always an array. */
  dependencies: TaskDependency[];
  /** Agent UUID of the executor. Cleared to null on most status moves. */
  assignee: string | null;
  taskType?: TaskType;
  priority?: TaskPriority;
  /** UNLIKE createdAt/updatedAt this is NOT converted with .toISOString():
   *  rowToTask passes the raw pg Date through, so an in-process consumer sees a
   *  Date while an HTTP client sees the ISO string JSON.stringify makes of it. */
  dueDate?: string;
  source: TaskSource | null;
  /** First human opening of an MCP/API task; shared across board members. */
  humanViewedAt: string | null;
  /** Non-null ONLY on a recurring rule (`isTemplate`); always null on a card. */
  recurrence: TaskRecurrence | null;
  /** True on a recurring RULE: it holds the schedule, never appears on a board
   *  and is never executed. Every task listing filters these out — they are
   *  reached through GET /api/tasks/templates only. */
  isTemplate: boolean;
  /** On a run: the rule that spawned it. null on an ordinary task. */
  templateId: string | null;
  /** On a run: its 1-based number within the rule. Keeps climbing after the
   *  retention sweep deletes older runs. */
  occurrenceSeq: number | null;
  /** `row.commits || []` — always an array. */
  commits: TaskCommit[];
  /** Drive/OneDrive items the task's runs wrote — always an array. */
  storageChanges: TaskStorageChange[];
  /** `row.history || []` — always an array. */
  history: TaskHistoryEntry[];
  /** Comment thread, oldest first — always an array (normalizeComments). */
  comments: TaskComment[];
  /** Free-text message set by markTaskError. */
  error?: string;
  /** ISO 8601. The DDL has no NOT NULL, but the INSERT always writes NOW(). */
  createdAt: string;
  /** ISO 8601, and LOAD-BEARING: TasksBoard uses Date.parse(updatedAt) to decide
   *  whether a socket payload beats a loadTasks() response. */
  updatedAt: string;
  completedAt?: string;
  startedAt?: string;
  /** Every live-task getter filters `deleted_at IS NULL`, so on the normal paths
   *  this key is always absent; it is only really present on GET /tasks/deleted. */
  deletedAt?: string;
  /** User UUID, written by a separate UPDATE. */
  deletedBy?: string;
  executionStatus?: TaskExecutionStatus;
  /** Explicit `!= null` guard in the mapper, so 0 survives. */
  completedActionIdx?: number;
  /** Internal workflow marker (a column/status id) that leaks onto the public
   *  payload under a leading underscore. It genuinely reaches the browser on
   *  every GET /tasks; no consumer reads it. */
  _pendingOnEnter?: TaskStatus;
  /** `|| false`. Drives the busy spinner and the drag lock. */
  actionRunning: boolean;
  /** Several emit paths `delete` the key rather than nulling it, so ABSENCE is
   *  the real wire state. */
  actionRunningAgentId?: string;
  /** Legacy rows may still carry 'execute', a removed mode — and, since nothing
   *  validates the workflow action that wrote it, an unknown one. */
  actionRunningMode?: StoredAgentMode;
  /** The column the task was in before erroring — a workflow column id,
   *  validated against the board's columns. */
  errorFromStatus?: TaskStatus;
  /** `|| false`. */
  isManual: boolean;
  /** `|| null` — see TaskTrustLevel. */
  trustLevel: TaskTrustLevel | null;
  /** `Array.isArray(...) ? ... : []` — always an array. */
  securityFlags: TaskSecurityFlag[];
  /** BIGINT NOT NULL DEFAULT 0. node-postgres returns BIGINT as a STRING, hence
   *  the mapper's `parseInt(row.position, 10) || 0` — so this really is a number
   *  on the wire. */
  position: number;
  /** NULLABLE despite the DDL: the CREATE TABLE says NOT NULL DEFAULT 'prod' but
   *  the idempotent migration for pre-existing databases is a plain
   *  `ADD COLUMN IF NOT EXISTS environment TEXT`, so legacy rows return null.
   *  Values are hostname-derived: 'prod' | 'dev' | any subdomain. */
  environment: string | null;
  /** ENRICHMENT, not part of rowToTask: present ONLY on the GET /tasks response,
   *  absent from every `task:updated` payload. */
  agentName?: string | null;
  /** ENRICHMENT via enrichAssignee — on GET /tasks and on emitTaskUpdated, but
   *  ABSENT from the `task:updated` emitted right after creation. */
  assigneeName?: string | null;
  /** Same enrichment path as assigneeName. */
  assigneeIcon?: string | null;
}

/**
 * What a `task:updated` socket frame actually carries. NOT a `Task`.
 *
 * Every key is optional AND nullable, except `id`. That is not vagueness — it is
 * the intersection of what the ten emit sites can produce, and it needs no
 * guessing about which key set each one sends:
 *
 *  - OPTIONAL, because the frame emitted right after creation is the hand-built
 *    in-memory `newTask` (api/src/services/agentManager/tasks.ts:172-222), which
 *    simply has no updatedAt / commits / title / project / projectId /
 *    repoHtmlUrl / assignee / actionRunning key at all.
 *  - NULLABLE, because the mutation paths emit the MUTATED task object, and they
 *    write explicit nulls where rowToTask writes `|| undefined`:
 *    clearExecutionOnMove sets `startedAt = null`, `executionStatus = null`
 *    (api/src/services/taskMutations.ts:98-99) and `completedActionIdx = null`
 *    (:104) — on the most frequent path there is, a drag between columns.
 *  - `id` is the one guarantee: every emitter spreads a task that has one, and
 *    the handler's first line is `if (!task?.id) return` (TasksBoard.tsx:278).
 *
 * Adopting it turns the two laundering sites in TasksBoard's socket handler into
 * type errors: `return [...prev, task]` (:284) inserts a frame into the Task[]
 * that GET /tasks fills, and `updated[idx] = { ...existing, ...task }` (:297)
 * spreads its explicit nulls over a real Task. Merge a frame onto a `Task`
 * deliberately — field by field, or behind a guard — before treating it as one.
 *
 * The two halves bite at different times. The optionality half is already a
 * TS2322 under today's flags, so `[...prev, frame]` fails as soon as the state is
 * typed. The nullability half needs `strictNullChecks`, the next flag on the
 * tsconfig.json ratchet — until it lands, the spread merge stays silent.
 */
export type TaskSocketPayload = { [K in keyof Task]?: Task[K] | null } & Pick<Task, 'id'>;

/**
 * The narrower frame emitted once, immediately after creation
 * (api/src/services/agentManager/tasks.ts:222). It is a plain partial rather than
 * a nullable one: `newTask` is built from scratch and never passes through the
 * mutators that write explicit nulls, so its missing fields are missing KEYS.
 *
 * Assignable to TaskSocketPayload, so a handler typed on that accepts both.
 */
export type TaskCreatedEvent = Partial<Task> & Pick<Task, 'id'>;
