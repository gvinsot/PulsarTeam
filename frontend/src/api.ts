import type { RunnerHardware } from './types/runnerHardware';
import type { VoiceSessionConfig } from './lib/voice/types';
import type {
  AdminBoardListItem,
  Agent,
  AgentCredentialsUpdate,
  AgentMcpAuthUpdate,
  AgentRagDocument,
  AgentTemplate,
  AgentTimeSeries,
  LadderApiKeyScope,
  OpenApiDocument,
  ScopedApiKeyCreated,
  ScopedApiKeyListResponse,
  AvailableRepo,
  AvailableStorage,
  Board,
  BoardListItem,
  BoardTab,
  NewBoard,
  BoardPermission,
  BoardPluginsResponse,
  BoardShare,
  BoardShareMutationResult,
  BoardWorkflow,
  AnalyticsBoardsResponse,
  AnalyticsErrorsResponse,
  AnalyticsTasksResponse,
  BudgetAlertsResponse,
  BudgetByAgentRow,
  BudgetConfig,
  BudgetConfigUpdateResponse,
  BudgetDailyPoint,
  BudgetSummaryResponse,
  BudgetTimelineGroupBy,
  BudgetTimelinePoint,
  CodeGraphDirection,
  CodeGraphResponse,
  CodeIndexProjectResponse,
  CommitDiff,
  ConversationMessage,
  ExternalVoiceConfig,
  GitHubActivityResponse,
  GitHubBranch,
  GitHubFileContent,
  GitHubTreeEntry,
  GitHubTreeResponse,
  ImpersonateResponse,
  LlmConfig,
  LlmConfigDraft,
  McpServer,
  McpTestResult,
  OAuthAuthUrlResponse,
  OAuthProviderStatus,
  OrphanAgentOwnerResult,
  OrphanAgentsResponse,
  Plugin,
  PluginDraft,
  PluginMcpDraft,
  Project,
  ProjectConfigBundle,
  ProjectDetail,
  ProjectImportResult,
  ProjectListItem,
  ProjectMutationAck,
  ProjectStatsResponse,
  ProjectTaskStats,
  ProjectTimeSeries,
  ReminderConfig,
  SessionPayload,
  SocialChannel,
  SocialChannelUpdate,
  SocialProvider,
  Settings,
  StoredAgentMode,
  Task,
  TaskAttachment,
  TaskComment,
  TaskCostSummary,
  TaskLoopMetrics,
  TaskCreatedEvent,
  TaskExecutionStatus,
  TaskHistoryEntry,
  TaskPriority,
  TaskRecurrencePeriod,
  TaskSocketPayload,
  TaskStatus,
  TaskType,
  TermsAcceptedResponse,
  TutorialCompletedResponse,
  PendingUsersCount,
  PendingUsersResponse,
  User,
  UserApprovedResponse,
  UserDirectoryEntry,
  UserMutationResult,
  UserRole,
  VerifyResponse,
} from './types';

const API_BASE = '/api';

const DEFAULT_TIMEOUT_MS = 30000;
/** One shared website of an agent or board (api/src/services/authBrowser.ts BrowserStatus). */
export interface AuthBrowserSession {
  exists: boolean;
  connected: boolean;
  canControl?: boolean;
  canRead?: boolean;
  canInteract?: boolean;
  browserLocation?: 'server';
  pageState?: 'loading' | 'ready' | 'empty' | 'login_required' | 'challenge' | 'navigation_failed';
  sessionId?: string;
  phase?: 'pending' | 'login' | 'ready' | 'reauth_required';
  site?: string;
  expiresAt?: number;
  /** Absolute lifetime chosen by the user who shared it (8 h by default). */
  lifetimeHours?: number;
  /** Sign-in credentials are stored: the server signs in again when rejected. */
  autoLogin?: boolean;
  /** Automatic sign-in stopped after repeated failures until retried. */
  autoLoginBlocked?: boolean;
}
/** `status` (api/src/routes/authBrowser.ts): every website, `connected` if any is shared. */
export interface AuthBrowserStatus {
  configured: boolean;
  exists: boolean;
  connected: boolean;
  sessions?: AuthBrowserSession[];
}
/** Write-only: the API stores them encrypted and never returns them. */
export interface AuthBrowserCredentials {
  username: string;
  password: string;
  totpSecret?: string;
  loginUrl?: string;
}
export interface AuthBrowserControl {
  agentId?: string;
  boardId?: string;
  operation:
    | 'status'
    | 'prepare_import'
    | 'import'
    | 'activate'
    | 'takeover'
    | 'disconnect'
    | 'set_lifetime'
    | 'set_credentials'
    | 'clear_credentials'
    | 'relogin';
  sessionId?: string;
  lifetimeHours?: number;
  credentials?: AuthBrowserCredentials;
  /** Origin of the website session a command targets. */
  site?: string;
  url?: string;
  storage?: {
    cookies: {
      name: string;
      value: string;
      path: string;
      expires: number;
      httpOnly: boolean;
      sameSite: 'Strict' | 'Lax' | 'None';
    }[];
    localStorage: { name: string; value: string }[];
  };
}
// LLM/Docker-bound operations legitimately run for minutes — only guard
// against requests that hang forever.
const LONG_TIMEOUT_MS = 600000;

/* ── Shapes this module owns ──────────────────────────────────────────────────
 *
 * Everything below is a wire shape that has no home in `./types` because it is
 * either a REQUEST body (the types module describes what the API produces) or a
 * response the module deliberately does not model. They live here, next to the
 * single call site that uses them, and are exported so consumers can name them.
 */

/**
 * A task as returned by the MUTATION routes, which is NOT the same thing as a
 * `Task`.
 *
 * `Task` describes the GET /tasks body, where rowToTask coalesces missing values
 * to `undefined`. The mutation routes instead `res.json()` the MUTATED in-memory
 * object, and the mutators write EXPLICIT `null` into exactly these eight fields:
 * clearExecutionOnMove sets startedAt / executionStatus / completedActionIdx
 * (api/src/services/taskMutations.ts:98-104) and setTaskStatus additionally sets
 * completedAt / actionRunningAgentId / actionRunningMode / errorFromStatus /
 * error (api/src/services/agentManager/tasks.ts:283-308, :1006-1015).
 *
 * Every other key keeps its `Task` type: the object still comes out of rowToTask.
 * Under today's flags `string | null` collapses to `string`, so this is free; it
 * only starts speaking once `strictNullChecks` lands, which is the point.
 */
export type MutatedTask = Omit<
  Task,
  | 'startedAt'
  | 'completedAt'
  | 'executionStatus'
  | 'completedActionIdx'
  | 'actionRunningAgentId'
  | 'actionRunningMode'
  | 'errorFromStatus'
  | 'error'
> & {
  startedAt?: string | null;
  completedAt?: string | null;
  executionStatus?: TaskExecutionStatus | null;
  completedActionIdx?: number | null;
  actionRunningAgentId?: string | null;
  actionRunningMode?: StoredAgentMode | null;
  errorFromStatus?: TaskStatus | null;
  error?: string | null;
};

/**
 * A secondary repo as CLIENTS SEND it. NOT a `TaskSecondaryRepo`: the write
 * schema makes `provider` optional (api/src/schemas/tasks.ts:32) and
 * normalizeSecondaryRepos defaults it to 'github', so the response shape always
 * has one while the request shape need not.
 */
export interface TaskSecondaryRepoInput {
  provider?: string;
  fullName: string;
}

/**
 * The `recurrence` sub-object as CLIENTS SEND it. NOT a `TaskRecurrence`:
 * `originalStatus`, `lastResetAt` and the run counters are stamped server-side
 * (api/src/services/taskRecurrence.ts), and `enabled` is the only key the server
 * reads before rebuilding the rest — `{ enabled: false }` is how the UI turns
 * recurrence off, which DELETES the rule.
 *
 * Sending it on a card is what CREATES the rule (the card becomes its run #1);
 * sending it on a rule edits that rule's schedule.
 */
export interface TaskRecurrenceInput {
  enabled: boolean;
  period?: TaskRecurrencePeriod;
  intervalMinutes?: number;
  /** Days a finished run is kept. null / 0 both mean "keep everything". */
  historyRetentionDays?: number | null;
  /** How many finished runs to keep. null / 0 mean "unlimited". */
  keepLastOccurrences?: number | null;
  /** Default 'skip' — do not start a run while the previous one is unfinished. */
  onOverlap?: 'skip' | 'spawn';
}

/**
 * Body of PUT /api/tasks/:id — the board-level task update
 * (api/src/schemas/tasks.ts:11-42). NOT a `Partial<Task>`: the destination column
 * is called `column` here (not `status`), the schema carries a `description` and a
 * `type` that rowToTask never emits, and every string field is
 * `.optional().nullable()`, so `null` is an accepted way to clear one.
 */
export interface TaskUpdateInput {
  runnerNode?: string | null;
  runnerHardware?: RunnerHardware | null;
  reasoningEffort?: import('./types/reasoningEffort').ReasoningEffort | null;
  title?: string | null;
  description?: string | null;
  /** The destination column id — `status` on the response side. */
  column?: TaskStatus | null;
  boardId?: string | null;
  agentId?: string | null;
  /** Legacy alias of taskType, still accepted by the schema. */
  type?: TaskType | null;
  taskType?: TaskType | null;
  priority?: TaskPriority | null;
  dueDate?: string | null;
  position?: number;
  isManual?: boolean;
  recurrence?: TaskRecurrenceInput | null;
  repoFullName?: string | null;
  repoProvider?: string | null;
  /** The schema accepts a bare 'owner/repo' string as well as the object form. */
  secondaryRepos?: Array<string | TaskSecondaryRepoInput>;
  storagePath?: string | null;
  storageProvider?: string | null;
  /** Replaces the whole list. */
  dependencies?: import('./types').TaskDependency[];
}

/**
 * Body of PATCH /api/agents/:agentId/tasks/:taskId — the agent-scoped updater
 * (api/src/routes/agents.ts:476-490). A different, smaller key set than
 * TaskUpdateInput: the column is `status` here, and `source` is rejected outright
 * with a 400 rather than ignored.
 */
export interface AgentTaskPatchInput {
  status?: TaskStatus;
  text?: string;
  title?: string;
  repoFullName?: string | null;
  repoProvider?: string | null;
  secondaryRepos?: TaskSecondaryRepoInput[];
  storageProvider?: string | null;
  storagePath?: string | null;
  recurrence?: TaskRecurrenceInput | null;
  taskType?: TaskType;
  isManual?: boolean;
}

/**
 * Body of POST /api/agents and PUT /api/agents/:id.
 *
 * ASYMMETRIC with `Agent` on exactly two fields, which is why it cannot be a bare
 * `Partial<Agent>`: `mcpAuth` and `credentials` are read back as redacted presence
 * markers (AgentMcpAuthRef / AgentCredentialRef) but are WRITTEN as plaintext
 * (AgentMcpAuthUpdate / AgentCredentialsUpdate, where '' deletes an entry).
 * `batchSize` is create-only and never comes back on a read.
 */
export type AgentWriteInput = Partial<Omit<Agent, 'mcpAuth' | 'credentials'>> & {
  mcpAuth?: AgentMcpAuthUpdate;
  credentials?: AgentCredentialsUpdate;
  /** POST /agents only: > 1 switches the response to the batch envelope. */
  batchSize?: number;
};

export type ProjectionParams = Record<string, string>;

/** POST /api/agents with `batchSize > 1`, and every POST /api/agents/:id/batch. */
export interface AgentBatchCreated {
  batch: true;
  agents: Agent[];
}

/**
 * The two-armed 201 body of POST /api/agents (api/src/routes/agents.ts:141-144).
 * `batch` and `agents` are declared as absent-typed keys on the single-agent arm
 * so callers can read the discriminant — the created agent genuinely has neither
 * key, so `batch?: undefined` states a fact rather than widening one.
 */
export type AgentCreated = (Agent & { batch?: undefined; agents?: undefined }) | AgentBatchCreated;

/** Body of POST /api/users (api/src/schemas/users.ts:3). */
export interface UserCreateInput {
  username: string;
  password: string;
  /** REQUEST side, so this is not the read-side Rule 2: `UserRole` is what the
   *  zod enum accepts (api/src/schemas/users.ts:6) and anything else earns a 400.
   *  The `(string & {})` tail exists because UsersTab holds the `<select>` value
   *  as a plain string; it keeps autocompletion without pretending that form
   *  state is already narrowed. */
  role?: UserRole | (string & {});
  displayName?: string;
}

/** Body of PUT /api/users/:id — every field optional (schemas/users.ts:10). */
export type UserUpdateInput = Partial<UserCreateInput>;

/**
 * Body of PUT /api/boards/:id (api/src/schemas/boards.ts:28). `.passthrough()`,
 * so unknown keys survive validation — but updateBoard only persists the columns
 * named here, which is why this stays a closed shape rather than an index
 * signature.
 */
export interface BoardUpdateInput {
  skillLoading?: Board['skillLoading'];
  name?: string;
  workflow?: BoardWorkflow;
  filters?: Record<string, unknown>;
  plugins?: string[];
  mcp_auth?: Board['mcp_auth'];
}

/**
 * The body of every integration `GET /<provider>/status` route. ONE declaration
 * for two producers that do not agree:
 *
 *  - OAuth providers — onedrive, gmail, outlook, gdrive, slack, github
 *    (api/src/routes/oauthProviderRoutes.ts:137) — emit `configured`, `connected`,
 *    `agentId`, `boardId` plus per-provider extras (email, username…).
 *  - CREDENTIAL providers — jira, wordpress, s3, azure
 *    (api/src/routes/lib/credentialConnector.ts:90-108) — emit NO `configured` key
 *    at all, and their two early returns omit `agentId`/`boardId` as well.
 *
 * Hence the `| undefined` on the three keys the credential half can omit: they are
 * declared present-but-possibly-undefined rather than optional because
 * ConnectStatus (components/connect/useConnectStatus.ts) requires `configured`,
 * and the widgets are out of this pass's scope. Under `strictNullChecks` that
 * mismatch surfaces at the widget, which is where it belongs.
 *
 * The index signature carries the per-provider extras, which no route declares.
 */
export interface IntegrationStatus {
  /** ABSENT on jira / wordpress / s3. */
  configured: boolean | undefined;
  connected: boolean;
  /** Absent on the credential connector's unresolvable-scope branch. */
  agentId: string | null | undefined;
  boardId: string | null | undefined;
  [key: string]: unknown;
}

/** POST /<provider>/disconnect, and the credential connectors' POST /connect. */
export interface IntegrationAck {
  success: boolean;
  [key: string]: unknown;
}

/**
 * GET /api/local-folder/status — the desktop-bridge presence probe. Per-USER, not
 * agent- or board-scoped, so it shares nothing with IntegrationStatus.
 * Produced by api/src/routes/localFolder.ts:22.
 */
export interface LocalFolderStatus {
  connected: boolean;
  /** `info?.folders ?? []`. Every entry is run through `String()` when the
   *  desktop registers (api/src/ws/socketHandler.ts:118), so these really are
   *  strings. */
  folders: string[];
  /** `Date.now()` at registration — epoch milliseconds, not an ISO string. */
  registeredAt: number | null;
  /** `process.env.DESKTOP_DOWNLOAD_URL || null`. */
  downloadUrl: string | null;
}

/**
 * GET /api/codex-auth/:ownerId/status (api/src/routes/codexAuth.ts:23 and :39).
 * `plan` is a closed set: the handler seeds it to 'unknown' and only ever
 * overwrites it with one of the other three literals. Both timestamps are EPOCH
 * MILLISECONDS, not ISO strings — `Date.parse(...)` and `new Date(...).getTime()`
 * (api/src/services/database/oauthTokens.ts:99).
 */
export type CodexAuthStatus =
  | { authenticated: false; ownerId: string }
  | {
      authenticated: true;
      ownerId: string;
      plan: 'unknown' | 'chatgpt-oauth' | 'api-key' | 'opaque';
      expiresAt: number | null;
      updatedAt: number | null;
    };

/** The `{ ok: true }` acknowledgement used by the task and codex-auth routes. */
export interface OkAck {
  ok: boolean;
}

/** The `{ success: true }` acknowledgement used by the agent/board/user routes. */
export interface SuccessAck {
  success: boolean;
}

/**
 * Per-session CSRF token.
 *
 * The session itself is an HttpOnly cookie that nothing here can read — that is
 * the point: a script injection can no longer lift the credential off the page.
 * What it costs is CSRF exposure, since the browser now attaches the session by
 * itself, so the API requires this token in `X-CSRF-Token` on every
 * state-changing request. The server hands it over in the login and
 * /auth/verify responses.
 *
 * It is held in memory only — deliberately not in localStorage, which is what
 * we just moved the session out of. A reload drops it, and App re-obtains it
 * from /auth/verify on boot.
 */
let csrfToken: string | null = null;

export function setCsrfToken(token: string | null | undefined): void {
  csrfToken = token || null;
}

// Browsers have no default fetch timeout, so a wedged backend would hang
// callers forever. Callers can override by passing their own `signal`.
function apiFetch(url: string, opts: RequestInit = {}): Promise<Response> {
  return fetch(url, {
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    // The session cookie is the credential. Same-origin defaults to sending it
    // anyway; explicit because the desktop shell proxies these same calls.
    credentials: 'include',
    ...opts,
  });
}

function getHeaders(): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
  };
}

// The parsed body is `unknown` until we prove otherwise, so reading `.error` off
// it needs an actual check rather than a cast.
function errorFromBody(data: unknown, status: number): string {
  if (data && typeof data === 'object' && 'error' in data) {
    const { error } = data;
    if (typeof error === 'string' && error) {
      // A zod 400 is `{ error: 'Validation failed', details: [{path, message}] }`
      // (api/src/lib/validate.ts:18). On its own the envelope names no field, so
      // anything that shows this string to a user says only that something was
      // wrong. Append the first issue, which is the one that actually happened.
      const detail = firstValidationDetail(data);
      return detail ? `${error}: ${detail}` : error;
    }
  }
  return `Request failed (${status})`;
}

/** `path: message` of the first zod issue in a 400 body, or '' if there is none. */
function firstValidationDetail(data: object): string {
  if (!('details' in data) || !Array.isArray(data.details)) return '';
  const [first] = data.details;
  if (!first || typeof first !== 'object') return '';
  const path = 'path' in first && typeof first.path === 'string' ? first.path : '';
  const message = 'message' in first && typeof first.message === 'string' ? first.message : '';
  if (!message) return '';
  return path ? `${path} — ${message}` : message;
}

/** The machine-readable `code` of an error body (`{ error, code }`), if any. */
function errorCodeFromBody(data: unknown): string | undefined {
  if (data && typeof data === 'object' && 'code' in data) {
    const { code } = data;
    if (typeof code === 'string' && code) return code;
  }
  return undefined;
}

async function handleResponse<T>(res: Response): Promise<T> {
  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    // Non-JSON body (proxy error page, plain-text 404) — fall back to status.
    data = {};
  }
  if (!res.ok) {
    // `code` rides along when the body names one, so a caller can branch on it
    // (e.g. ACCOUNT_PENDING_APPROVAL on a login) instead of on the message.
    const code = errorCodeFromBody(data);
    throw Object.assign(new Error(errorFromBody(data, res.status)), {
      status: res.status,
      ...(code && { code }),
    });
  }
  // ── THE TYPE BOUNDARY ──────────────────────────────────────────────────────
  // This assertion is the single place in the frontend where an untyped wire
  // value becomes a typed one. JSON.parse cannot know what it produced, and no
  // runtime validator sits between the API and this line, so `T` is a CLAIM: it
  // is only as true as the per-endpoint annotations below, which is why each of
  // them cites the handler it was read from. Do not copy this pattern anywhere
  // else — every other file gets its types from here, already narrowed.
  return data as T;
}

// Verb helpers — every endpoint below reads as method + path (+ payload).
// `long: true` swaps in the LONG_TIMEOUT_MS signal for LLM/Docker-bound calls;
// `auth: false` marks a public endpoint.
//
// `auth: false` no longer suppresses a credential — the session is a cookie the
// browser attaches either way. It only means "this route works logged out", and
// for GETs it also keeps the request header-free (and therefore preflight-free).
// Bodied verbs always send the CSRF token when we hold one: a public POST made
// while a session happens to be active is still CSRF-checked server-side.
type RequestOpts = { long?: boolean; auth?: boolean };

const request =
  (method: string) =>
  <T>(path: string, body?: unknown, opts: RequestOpts = {}): Promise<T> =>
    apiFetch(`${API_BASE}${path}`, {
      method,
      headers: getHeaders(),
      ...(body !== undefined && { body: JSON.stringify(body) }),
      ...(opts.long && { signal: AbortSignal.timeout(LONG_TIMEOUT_MS) }),
    }).then(res => handleResponse<T>(res));

// For GETs `auth: false` sends no headers at all — the public
// /auth/{provider}/status|url routes must stay header-free.
const get = <T>(path: string, opts: { auth?: boolean } = {}): Promise<T> =>
  apiFetch(`${API_BASE}${path}`, opts.auth === false ? {} : { headers: getHeaders() }).then(res =>
    handleResponse<T>(res)
  );

const post = request('POST');
const put = request('PUT');
const patch = request('PATCH');
const del = request('DELETE');

// PATCH /agents/:agentId/tasks/:taskId — shared by the agent-scoped task
// updaters below. Distinct from the standalone board-level `updateTask`
// export, which PUTs /tasks/:taskId.
const patchAgentTask = (agentId: string, taskId: string, fields: AgentTaskPatchInput) =>
  patch<MutatedTask>(`/agents/${agentId}/tasks/${taskId}`, fields);

// Shared agentId/boardId querystring + body builders for the per-agent /
// per-board integration endpoints.
const abQuery = (agentId?: string, boardId?: string) => {
  const params = new URLSearchParams();
  if (agentId) params.set('agentId', agentId);
  if (boardId) params.set('boardId', boardId);
  const qs = params.toString();
  return qs ? `?${qs}` : '';
};

const abBody = (agentId?: string, boardId?: string) => ({
  ...(agentId && { agentId }),
  ...(boardId && { boardId }),
});

// status + disconnect pair common to every integration provider; connect
// shapes differ per provider (Jira/WordPress/S3) and stay bespoke.
const integration = (base: string) => ({
  status: (agentId?: string, boardId?: string) =>
    get<IntegrationStatus>(`/${base}/status${abQuery(agentId, boardId)}`),
  disconnect: (agentId?: string, boardId?: string) =>
    post<SuccessAck>(`/${base}/disconnect`, abBody(agentId, boardId)),
});

// OAuth-based integrations additionally expose an auth-url endpoint.
const oauthIntegration = (base: string) => ({
  ...integration(base),
  authUrl: (agentId?: string, boardId?: string) =>
    get<{ authUrl: string }>(`/${base}/auth-url${abQuery(agentId, boardId)}`),
});

/**
 * sessionStorage key holding the OAuth `state` for the login flow in flight.
 *
 * Shared by the two halves that must agree on it: LoginPage.tsx writes it when
 * it opens the provider, App.tsx reads it back on the callback and refuses the
 * exchange unless the provider echoed the same value. sessionStorage, not
 * localStorage — the binding is meant to die with the tab that started it.
 */
export const OAUTH_STATE_KEY = 'oauth_login_state';

// Login OAuth (sign-in providers) — public routes: status/url send no
// headers at all, callback sends only Content-Type (no Authorization).
const loginProvider = (base: string) => ({
  status: () => get<OAuthProviderStatus>(`/auth/${base}/status`, { auth: false }),
  url: (redirectUri: string) =>
    get<OAuthAuthUrlResponse>(`/auth/${base}/url?redirect_uri=${encodeURIComponent(redirectUri)}`, {
      auth: false,
    }),
  callback: (code: string, redirectUri: string, state: string) =>
    post<SessionPayload>(
      `/auth/${base}/callback`,
      { code, redirect_uri: redirectUri, state },
      {
        auth: false,
      }
    ),
});

const googleLogin = loginProvider('google');
const microsoftLogin = loginProvider('microsoft');
const githubLogin = loginProvider('github');

// OneDrive keeps a custom authUrl for its `consumer` flag.
const onedrive = integration('onedrive');
const gmail = oauthIntegration('gmail');
const outlook = oauthIntegration('outlook');
const gdrive = oauthIntegration('gdrive');
const slack = oauthIntegration('slack');
const github = oauthIntegration('github');
const jira = integration('jira');
const wordpress = integration('wordpress');
const s3 = integration('s3');
const azure = integration('azure');

export interface NewTaskOptions {
  runnerHardware?: RunnerHardware;
  reasoningEffort?: import('./types/reasoningEffort').ReasoningEffort | null;
  status?: TaskStatus;
  boardId?: string;
  repoFullName?: string;
  repoProvider?: string;
  secondaryRepos?: TaskSecondaryRepoInput[];
  recurrence?: TaskRecurrenceInput;
  taskType?: TaskType;
  isManual?: boolean;
  storagePath?: string | null;
  storageProvider?: string;
  dependencies?: import('./types').TaskDependency[];
}

/** Body shared by both task-creation doors (agent container / board-level). */
const newTaskBody = (text: string, opts: NewTaskOptions) => {
  const {
    status,
    boardId,
    repoFullName,
    secondaryRepos,
    recurrence,
    taskType,
    isManual,
    repoProvider = 'github',
    storagePath = null,
    storageProvider = 'onedrive',
  } = opts;
  return {
    text,
    ...(opts.runnerHardware && { runnerHardware: opts.runnerHardware }),
    ...(opts.reasoningEffort && { reasoningEffort: opts.reasoningEffort }),
    ...(status && { status }),
    ...(boardId && { boardId }),
    ...(repoFullName && { repoFullName, repoProvider }),
    ...(secondaryRepos && secondaryRepos.length > 0 && { secondaryRepos }),
    ...(storagePath && { storagePath, storageProvider }),
    ...(recurrence && { recurrence }),
    ...(opts.dependencies?.length && { dependencies: opts.dependencies }),
    ...(taskType && { taskType }),
    ...(isManual && { isManual }),
  };
};

export const api = {
  getRunnerNodes: () =>
    get<{ runner: string; node: string; hardware?: RunnerHardware; online: boolean }[]>(
      '/tasks/runner-nodes'
    ),
  // Health — the public liveness probe (api/src/index.ts:312). The only call that
  // bypasses handleResponse, so the declared return type is what widens
  // `res.json()`'s `any` here instead of an assertion.
  getHealth: (): Promise<{ status: 'ok'; database: 'connected' | 'unavailable' }> =>
    apiFetch(`${API_BASE}/health`).then(res => res.json()),

  // Auth
  login: (username: string, password: string) =>
    post<SessionPayload>('/auth/login', { username, password }, { auth: false }),

  verify: () => get<VerifyResponse>('/auth/verify'),

  // Drops the session cookie server-side. The page cannot clear an HttpOnly
  // cookie itself, so logging out is a request, not a local delete.
  logout: () => post<OkAck>('/auth/logout'),

  acceptTerms: () => post<TermsAcceptedResponse>('/auth/accept-terms'),

  completeTutorial: () => post<TutorialCompletedResponse>('/auth/complete-tutorial'),

  // Google OAuth
  googleStatus: googleLogin.status,
  googleAuthUrl: googleLogin.url,
  googleCallback: googleLogin.callback,

  // Microsoft OAuth
  microsoftStatus: microsoftLogin.status,
  microsoftAuthUrl: microsoftLogin.url,
  microsoftCallback: microsoftLogin.callback,

  // GitHub OAuth (login)
  githubAuthUrl: githubLogin.url,
  githubAuthCallback: githubLogin.callback,

  // Agents. The list view omits heavy per-agent blobs; pass view:'detail',
  // fields or include when a caller deliberately needs a wider projection.
  getAgents: (params: ProjectionParams = {}) => {
    const qs = new URLSearchParams({ view: 'list', ...params }).toString();
    return get<Agent[]>(`/agents?${qs}`);
  },

  getAgent: (id: string, params: ProjectionParams = {}) => {
    const qs = new URLSearchParams(params).toString();
    return get<Agent>(`/agents/${id}${qs ? '?' + qs : ''}`);
  },

  // Tasks (direct from tasks table)
  getAllTasks: (params: ProjectionParams = {}) => {
    const qs = new URLSearchParams({ view: 'list', ...params }).toString();
    return get<TaskSocketPayload[]>(`/tasks?${qs}`);
  },

  getTaskHistory: (taskId: string) => get<TaskHistoryEntry[]>(`/tasks/${taskId}/history`),

  getProjectStats: (days = 30) => get<ProjectStatsResponse>(`/tasks/project-stats?days=${days}`),

  // Returns the batch envelope instead of a bare Agent when batchSize > 1
  // (api/src/routes/agents.ts:141).
  createAgent: (config: AgentWriteInput) => post<AgentCreated>('/agents', config, { long: true }),

  updateAgent: (id: string, updates: AgentWriteInput) => put<Agent>(`/agents/${id}`, updates),

  convertAgentToBatch: (id: string, batchSize: number) =>
    post<AgentBatchCreated>(`/agents/${id}/batch`, { batchSize }, { long: true }),

  deleteAgent: (id: string) => del<SuccessAck>(`/agents/${id}`),

  // Orphan agents (admin only). Agents with no board AND no reachable owner are
  // invisible to every non-admin, so both of these are requireRole('admin') and
  // are only ever reached from the AdminPanel.
  getOrphanAgents: () => get<OrphanAgentsResponse>('/agents/orphans'),

  // Reassigning an owner is an administration act, never a user-level one.
  setAgentOwner: (id: string, ownerId: string) =>
    put<OrphanAgentOwnerResult>(`/agents/${id}/owner`, { ownerId }),

  stopAgent: (id: string) => post<OkAck & { stopped: boolean }>(`/agents/${id}/stop`),

  // Task-level stop: clears the actionRunning flag on a task without
  // requiring the executor agent to still exist. Useful as a fallback when
  // the executor has been recycled and stopAgent returns 404.
  stopTask: (taskId: string) => post<OkAck>(`/tasks/${taskId}/stop`),

  /** Let agents work on an external (insert-key) task. Human sessions only. */
  approveTask: (taskId: string) => post<MutatedTask>(`/tasks/${taskId}/approve`),

  // `response` is whatever agentManager.sendMessage resolved to — a
  // `Promise<any>` in api/src with no declared shape (index.ts:153), so the
  // honest declaration here is unknown, not a string.
  chatAgent: (id: string, message: string) =>
    post<{ response: unknown }>(`/agents/${id}/chat`, { message }, { long: true }),

  // GET /agents/:id/history returns a BARE array (routes/agents.ts:218). The
  // `history?: undefined` marker is not a second arm: it states that the array
  // has no such property, which is exactly what ExternalVoiceChatTab's
  // `data?.history` probe reads — a dead branch kept compiling by declaration,
  // not by pretending an envelope exists.
  getHistory: (id: string) =>
    get<ConversationMessage[] & { history?: undefined }>(`/agents/${id}/history`),

  reloadHistory: (id: string) => post<ConversationMessage[]>(`/agents/${id}/history/reload`),

  clearHistory: (id: string) => del<SuccessAck>(`/agents/${id}/history`),

  getCodexAuthStatus: (ownerId: string) => get<CodexAuthStatus>(`/codex-auth/${ownerId}/status`),

  // `authJson` is the PARSED auth.json, not its text: the route 400s unless
  // `typeof authJson === 'object'`, then reads `authJson.tokens.access_token` /
  // `authJson.OPENAI_API_KEY` and re-stringifies it
  // (api/src/routes/codexAuth.ts:47-56). `unknown` because the caller hands over
  // a raw `JSON.parse` of a user-supplied file and the route is what validates
  // the shape — the previous `string` was simply the wrong type.
  uploadCodexAuth: (ownerId: string, authJson: unknown) =>
    post<OkAck>(`/codex-auth/${ownerId}`, { authJson }, { long: true }),

  deleteCodexAuth: (ownerId: string) => del<OkAck>(`/codex-auth/${ownerId}`),

  reloadContext: (id: string) => post<SuccessAck>(`/agents/${id}/reload-context`),

  restartRuntime: (id: string) =>
    post<SuccessAck>(`/agents/${id}/restart`, undefined, { long: true }),

  truncateHistory: (id: string, afterIndex: number) =>
    del<ConversationMessage[]>(`/agents/${id}/history/after/${afterIndex}`),

  // Same unknown `response` as chatAgent — the handoff resolves the same
  // sendMessage value (routes/agents.ts:328).
  handoff: (fromId: string, targetAgentId: string, context: string) =>
    post<{ response: unknown }>(
      `/agents/${fromId}/handoff`,
      { targetAgentId, context },
      { long: true }
    ),

  // `results` is agentManager.broadcastMessage's return value, which api/src
  // declares as `any` — nothing in the type module models it.
  broadcast: (message: string) =>
    post<{ results: unknown }>('/agents/broadcast/all', { message }, { long: true }),

  // Tasks
  //
  // The 201 body is the hand-built in-memory `newTask`
  // (api/src/services/agentManager/tasks.ts:172-226), NOT a rowToTask output: it
  // has no updatedAt / commits / title / project / assignee / actionRunning key,
  // and not even an agentId. TaskCreatedEvent is exactly that object; the extra
  // `taskId?: undefined` records that the `result.taskId` fallback in
  // AllCommitsDiffModal reads a key no producer writes.
  addTask: (agentId: string, text: string, opts: NewTaskOptions = {}) =>
    post<TaskCreatedEvent & { taskId?: undefined }>(
      `/agents/${agentId}/tasks`,
      newTaskBody(text, opts)
    ),

  // Board-level task (no owner agent): the door for a board with no agent yet.
  // The board comes from the path; a `boardId` in opts is ignored server-side.
  addBoardTask: (boardId: string, text: string, opts: Omit<NewTaskOptions, 'boardId'> = {}) =>
    post<TaskCreatedEvent>(`/boards/${boardId}/tasks`, newTaskBody(text, opts)),

  setTaskAssignee: (agentId: string, taskId: string, assigneeId: string | null) =>
    patch<MutatedTask>(`/agents/${agentId}/tasks/${taskId}/assignee`, { assigneeId }),

  refineTask: (agentId: string, taskId: string, refineAgentId: string) =>
    post<{ success: boolean; text: string }>(
      `/agents/${agentId}/tasks/${taskId}/refine`,
      { refineAgentId },
      { long: true }
    ),

  setTaskStatus: (agentId: string, taskId: string, status: TaskStatus) =>
    patchAgentTask(agentId, taskId, { status }),

  updateTask: (agentId: string, taskId: string, fields: AgentTaskPatchInput) =>
    patchAgentTask(agentId, taskId, fields),

  updateTaskRepo: (
    agentId: string,
    taskId: string,
    repoFullName: string | null,
    repoProvider = 'github'
  ) =>
    patchAgentTask(agentId, taskId, {
      repoFullName: repoFullName || null,
      repoProvider: repoFullName ? repoProvider : null,
    }),

  updateTaskSecondaryRepos: (
    agentId: string,
    taskId: string,
    secondaryRepos: TaskSecondaryRepoInput[]
  ) => patchAgentTask(agentId, taskId, { secondaryRepos: secondaryRepos || [] }),

  updateTaskStorage: (
    agentId: string,
    taskId: string,
    storagePath: string | null,
    storageProvider = 'onedrive'
  ) =>
    patchAgentTask(agentId, taskId, {
      storagePath: storagePath || null,
      storageProvider: storagePath ? storageProvider : null,
    }),

  removeTaskCommit: (agentId: string, taskId: string, hash: string) =>
    del<MutatedTask>(`/agents/${agentId}/tasks/${taskId}/commits/${hash}`),

  // RAG
  addRagDoc: (agentId: string, name: string, content: string) =>
    post<AgentRagDocument>(`/agents/${agentId}/rag`, { name, content }),

  addRagUrl: (agentId: string, name: string, url: string) =>
    post<AgentRagDocument>(`/agents/${agentId}/rag/url`, { name, url }),

  refreshRagDoc: (agentId: string, docId: string) =>
    post<AgentRagDocument>(`/agents/${agentId}/rag/${docId}/refresh`),

  deleteRagDoc: (agentId: string, docId: string) =>
    del<SuccessAck>(`/agents/${agentId}/rag/${docId}`),

  // Plugins (unified skills + MCP)
  getPlugins: () => get<Plugin[]>('/plugins'),

  // Both take a DRAFT, not a `Partial<Plugin>`. `Plugin` is the READ shape: its
  // `mcps` rows carry a server-minted `id` and an `apiKey` masked down to
  // `'' | '••••••••'`, neither of which a form can produce. The write schema is
  // looser on exactly those two fields — `id: z.string().optional()` and
  // `apiKey: z.string().max(500).optional()`, i.e. a plaintext key
  // (api/src/routes/plugins.ts:9,17) — which is what `PluginMcpDraft` spells out.
  // Typed as `Partial<…>` because PUT validates with `pluginSchema.partial()`
  // (plugins.ts:49) and POST is only ever handed a fully-populated draft anyway.
  createPlugin: (config: Partial<PluginDraft<PluginMcpDraft>>) => post<Plugin>('/plugins', config),

  updatePlugin: (id: string, updates: Partial<PluginDraft<PluginMcpDraft>>) =>
    put<Plugin>(`/plugins/${id}`, updates),

  deletePlugin: (id: string) => del<SuccessAck>(`/plugins/${id}`),

  // Agent plugin assignment — `plugins` is the agent's resulting skill-id list
  // (api/src/routes/agents.ts:853).
  assignPlugin: (agentId: string, pluginId: string) =>
    post<SuccessAck & { plugins: string[] }>(`/agents/${agentId}/plugins`, { pluginId }),

  removePlugin: (agentId: string, pluginId: string) =>
    del<SuccessAck>(`/agents/${agentId}/plugins/${pluginId}`),

  // Remote MCP catalog and explicit agent/board connections.
  searchMcpRegistry: (search: string, cursor = '') =>
    get<import('./types').RegistryPage>(
      `/remote-mcp/catalog?${new URLSearchParams({ search, cursor })}`
    ),
  installRegistryMcp: (
    name: string,
    version: string,
    remoteIndex: number,
    mode: 'oauth' | 'api_key'
  ) => post<Plugin>('/remote-mcp/catalog/install', { name, version, remoteIndex, mode }),
  getRemoteMcpStatus: (id: string, agentId?: string, boardId?: string) =>
    get<import('./types').RemoteMcpStatus>(
      `/remote-mcp/${id}/status?${new URLSearchParams(agentId ? { agentId } : boardId ? { boardId } : {})}`
    ),
  getRemoteMcpAuthUrl: (
    id: string,
    agentId?: string,
    boardId?: string,
    clientId?: string,
    clientSecret?: string
  ) =>
    post<{ authUrl: string }>(`/remote-mcp/${id}/auth-url`, {
      agentId,
      boardId,
      clientId: clientId || undefined,
      clientSecret: clientSecret || undefined,
    }),
  saveRemoteMcpKey: (
    id: string,
    data: { agentId?: string; boardId?: string; apiKey: string; headerName: string; prefix: string }
  ) => post<SuccessAck>(`/remote-mcp/${id}/api-key`, data),
  connectLocalMcp: (id: string, agentId?: string, boardId?: string) =>
    post<SuccessAck>(`/remote-mcp/${id}/local-connect`, { agentId, boardId }),
  disconnectRemoteMcp: (id: string, agentId?: string, boardId?: string) =>
    post<SuccessAck>(`/remote-mcp/${id}/disconnect`, { agentId, boardId }),
  testRemoteMcp: (id: string, agentId?: string, boardId?: string) =>
    post<{ success: boolean; toolCount: number }>(`/remote-mcp/${id}/test`, { agentId, boardId }),

  // MCP Servers
  getMcpServers: () => get<McpServer[]>('/mcp-servers'),

  // Throws (500) rather than 404ing on an unknown id — mcpManager._connectServer
  // raises, so this never resolves to null.
  connectMcpServer: (id: string) => post<McpServer>(`/mcp-servers/${id}/connect`),

  testMcpServer: (id: string, apiKey?: string) =>
    post<McpTestResult>(`/mcp-servers/${id}/test`, apiKey ? { apiKey } : undefined),

  // OneDrive OAuth (supports agentId or boardId)
  getOnedriveStatus: onedrive.status,

  getOnedriveAuthUrl: (agentId?: string, boardId?: string, opts?: { consumer?: boolean }) => {
    const params = new URLSearchParams();
    if (agentId) params.set('agentId', agentId);
    if (boardId) params.set('boardId', boardId);
    if (opts?.consumer) params.set('consumer', '1');
    const qs = params.toString();
    return get<{ authUrl: string }>(`/onedrive/auth-url${qs ? `?${qs}` : ''}`);
  },

  disconnectOnedrive: onedrive.disconnect,

  // Gmail OAuth (supports agentId or boardId)
  getGmailStatus: gmail.status,
  getGmailAuthUrl: gmail.authUrl,
  disconnectGmail: gmail.disconnect,

  // Outlook OAuth (supports agentId or boardId) — shares Microsoft OAuth client with OneDrive
  getOutlookStatus: outlook.status,
  getOutlookAuthUrl: outlook.authUrl,
  disconnectOutlook: outlook.disconnect,

  // Google Drive OAuth (supports agentId or boardId)
  getGdriveStatus: gdrive.status,
  getGdriveAuthUrl: gdrive.authUrl,
  disconnectGdrive: gdrive.disconnect,

  // Slack OAuth (supports agentId or boardId)
  getSlackStatus: slack.status,
  getSlackAuthUrl: slack.authUrl,
  disconnectSlack: slack.disconnect,

  // Provider-specific ephemeral session; permanent credentials stay on the API.
  getRealtimeToken: (agentId: string) => post<VoiceSessionConfig>('/realtime/token', { agentId }),

  // External voice (STT + LLM + TTS pipeline). The wsUrl values are same-origin
  // PATHS onto the api's voice proxy, not provider URLs, and carry no API key —
  // absolutise them with resolveVoiceWsUrl (lib/externalVoiceClient.ts).
  // SttConfig/TtsConfig, the browser-side session classes' constructor args,
  // stay in that module; ExternalVoiceConfig is the wire payload.
  getExternalVoiceConfig: (agentId: string) =>
    get<ExternalVoiceConfig>(`/external-voice/config/${encodeURIComponent(agentId)}`),

  // Global STT/TTS availability + WS endpoints for the regular text chat.
  // Same rule as getExternalVoiceConfig: pass wsUrl through resolveVoiceWsUrl,
  // which accepts both a proxy path and the absolute URL older builds returned.
  // agentId is optional and is only used to resolve a per-agent ttsVoiceId.
  // Each half is a two-arm union: the unavailable arm is `{ available: false }`
  // and carries no URL at all (api/src/routes/externalVoice.ts:91-101).
  getExternalVoiceServices: (agentId?: string) =>
    get<{
      stt:
        | { available: true; wsUrl: string; sampleRate: number; encoding: string; channels: number }
        | { available: false };
      tts:
        | {
            available: true;
            wsUrl: string;
            sampleRate: number;
            encoding: string;
            channels: number;
            voiceId: string;
          }
        | { available: false };
    }>(`/external-voice/services${agentId ? `?agentId=${encodeURIComponent(agentId)}` : ''}`),

  // Probes the configured STT or TTS WebSocket. service must be "stt" or "tts".
  // url + apiKey are optional — when omitted, the server uses the saved settings.
  // The body is probeWebSocket's result, an untyped local helper.
  testExternalVoiceService: (service: 'stt' | 'tts', url?: string, apiKey?: string) =>
    post<{ ok: boolean; error?: string; [key: string]: unknown }>(
      `/external-voice/test/${service}`,
      {
        ...(url ? { url } : {}),
        ...(apiKey !== undefined ? { apiKey } : {}),
      }
    ),

  // Templates
  getTemplates: () => get<AgentTemplate[]>('/templates'),

  // Admin: reset instructions by role
  resetInstructionsByRole: (role: string) =>
    post<SuccessAck & { role: string; resetCount: number; agentIds: string[] }>(
      `/agents/reset-instructions/${encodeURIComponent(role)}`
    ),

  // Projects (DB-backed)
  getProjects: () => get<ProjectListItem[]>('/projects'),

  getProject: (id: string) => get<ProjectDetail>(`/projects/${id}`),

  createProject: (name: string, description = '', rules = '') =>
    post<Project>('/projects', { name, description, rules }),

  // Guarded: a missing project 404s before res.json (routes/projects.ts:182).
  updateProject: (id: string, fields: Partial<Project>) => put<Project>(`/projects/${id}`, fields),

  deleteProject: (id: string) => del<ProjectMutationAck>(`/projects/${id}`),

  // Configuration transfer. The bundle holds the project, its boards, their
  // agents and the plugin / MCP definitions they reference — never a credential
  // (api/src/services/projectTransfer.ts).
  exportProject: (id: string) => get<ProjectConfigBundle>(`/projects/${id}/export`),

  // Always creates: a new project (renamed when the name is taken), new boards
  // and new agents. `name` overrides the bundle's project name.
  importProject: (
    bundle: ProjectConfigBundle,
    options: { name?: string; includeAgents?: boolean } = {}
  ) => post<ProjectImportResult>('/projects/import', { bundle, ...options }),

  // Project ↔ Board linking
  attachBoardToProject: (projectId: string, boardId: string) =>
    post<ProjectMutationAck>(`/projects/${projectId}/boards/${boardId}`),

  detachBoardFromProject: (projectId: string, boardId: string) =>
    del<ProjectMutationAck>(`/projects/${projectId}/boards/${boardId}`),

  // Storages accessible via the board's OneDrive plugin OAuth token (picker source)
  getBoardAvailableStorages: (boardId: string) =>
    get<AvailableStorage[]>(`/projects/boards/${boardId}/available-storages`),

  // Available repos from configured git connections (for the picker).
  // NOTE this is AvailableRepo[], not RepoPickerOption[]: App.tsx:114-123 remaps
  // every item into its own normalised shape before storing it — and that remap
  // reads `r.name`, a key NEITHER available-repos route emits (see AvailableRepo
  // in types/project.ts). `name?: undefined` says exactly that: the property is
  // readable and always absent.
  getAvailableRepos: () =>
    get<Array<AvailableRepo & { name?: undefined }>>('/projects/available-repos'),

  // Available repos via the board's GitHub plugin OAuth token (for BoardReposPanel)
  getBoardAvailableRepos: (boardId: string) =>
    get<AvailableRepo[]>(`/projects/boards/${boardId}/available-repos`),

  // Code Index — auto-index project by name
  indexProject: (projectName: string) =>
    post<CodeIndexProjectResponse>('/code-index/index-project', { projectName }, { long: true }),

  // GitHub explorer — all endpoints authenticate via the board's GitHub plugin OAuth.
  getGitHubActivity: (
    owner: string,
    repo: string,
    boardId: string,
    opts: { refresh?: boolean } = {}
  ) => {
    const params = new URLSearchParams({ boardId });
    if (opts.refresh) params.set('refresh', '1');
    return get<GitHubActivityResponse>(
      `/projects/github-activity/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}?${params}`
    );
  },

  getGitHubBranches: (owner: string, repo: string, boardId: string) =>
    get<GitHubBranch[]>(
      `/projects/github-branches/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}?boardId=${encodeURIComponent(boardId)}`
    ),

  getGitHubTree: (owner: string, repo: string, ref: string, boardId: string) =>
    get<GitHubTreeResponse>(
      `/projects/github-tree/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(ref)}?boardId=${encodeURIComponent(boardId)}`
    ),

  getGitHubFile: async (
    owner: string,
    repo: string,
    ref: string,
    entry: GitHubTreeEntry,
    boardId: string
  ): Promise<GitHubFileContent> => {
    const repository = `${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const path = entry.path.split('/').map(encodeURIComponent).join('/');
    const query = new URLSearchParams({ boardId });
    // Submodules point to commits, not blobs. Keep their contents lookup.
    if (entry.type !== 'blob') {
      return get<GitHubFileContent>(
        `/projects/github-file/${repository}/${encodeURIComponent(ref)}/${path}?${query}`
      );
    }

    const preview = await get<Pick<GitHubFileContent, 'content' | 'isBinary'>>(
      `/projects/github-blob/${repository}/${encodeURIComponent(entry.sha)}?${query}`
    );
    // Identical files share a blob, but each has its own location on GitHub.
    const location = `${ref.split('/').map(encodeURIComponent).join('/')}/${path}`;
    return {
      ...preview,
      htmlUrl: `https://github.com/${repository}/blob/${location}`,
      downloadUrl: `https://github.com/${repository}/raw/${location}`,
    };
  },

  // Code call-graph analysis (UI → services or services → UI), on-demand.
  analyzeCodeGraph: (
    owner: string,
    repo: string,
    boardId: string,
    {
      direction = 'ui-to-service',
      ref = 'main',
      refresh = false,
    }: { direction?: CodeGraphDirection; ref?: string; refresh?: boolean } = {}
  ) =>
    post<CodeGraphResponse>(
      `/projects/code-graph/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}?boardId=${encodeURIComponent(boardId)}`,
      { direction, ref, refresh },
      { long: true }
    ),

  // ── API keys (MCP) ──────────────────────────────────────────────────────
  // These manage the caller's OWN scoped keys: one per (user, scope) on
  // the ladder, any number of board-bound insert keys. Available to every
  // authenticated user: they are personal credentials, and the owner is part of
  // every server-side predicate.
  listMyApiKeys: () => get<ScopedApiKeyListResponse>('/settings/api-key/mine'),

  /** Mint or ROTATE the caller's key for one ladder scope. Returns the key once. */
  createMyApiKey: (scope: LadderApiKeyScope, name?: string) =>
    post<ScopedApiKeyCreated>('/settings/api-key/mine', { scope, name }),

  /**
   * Mint a NEW insert key bound to `boardId` (never rotates another one). The
   * caller must be able to edit the board — 404 otherwise. Returns the key once.
   */
  createInsertApiKey: (boardId: string, name?: string, allowedColumns?: string[]) =>
    post<ScopedApiKeyCreated>('/settings/api-key/mine', {
      scope: 'insert',
      board_id: boardId,
      name,
      ...(allowedColumns?.length ? { allowed_columns: allowedColumns } : {}),
    }),

  /**
   * Mint a NEW browser key (never rotates another one), opening only the web
   * browser MCP for another service. Returns the key once.
   */
  createBrowserApiKey: (name?: string) =>
    post<ScopedApiKeyCreated>('/settings/api-key/mine', { scope: 'browser', name }),

  /**
   * Mint a NEW llm key (never rotates another one), opening only the
   * OpenAI-compatible endpoint answered by the caller's agents. Returns the key once.
   */
  createLlmApiKey: (name?: string) =>
    post<ScopedApiKeyCreated>('/settings/api-key/mine', { scope: 'llm', name }),

  /** The generated OpenAPI 3.1 document of every key-authenticated surface. */
  getApiDocs: () => get<OpenApiDocument>('/settings/api-docs/openapi.json'),

  revokeMyApiKey: (id: string) =>
    del<SuccessAck>(`/settings/api-key/mine/${encodeURIComponent(id)}`),

  // General settings
  getSettings: () => get<Settings>('/settings/general'),

  updateSettings: (patch: Partial<Settings>) => put<Settings>('/settings/general', patch),

  // Reminder configuration
  getReminderConfig: () => get<ReminderConfig>('/settings/general/reminders'),

  updateReminderConfig: (patch: Partial<ReminderConfig>) =>
    put<ReminderConfig>('/settings/general/reminders', patch),

  // Boards (per-user multi-board)
  getBoards: () => get<BoardListItem[]>('/boards'),
  getBoardTabs: async () => {
    const tabs = await get<(BoardTab | BoardListItem)[]>('/boards?includeProjectBoards=true');
    // During a rolling upgrade the previous server returns only untyped Kanbans.
    return tabs.map((tab): BoardTab => ('type' in tab ? tab : { ...tab, type: 'kanban' }));
  },
  createBoardTab: (input: NewBoard) => post<BoardTab>('/boards', input),

  getUnseenTaskCounts: () => get<Record<string, number>>('/boards/unseen-task-counts'),

  markTaskViewed: (boardId: string, taskId: string) =>
    post<SuccessAck>(`/boards/${boardId}/tasks/${taskId}/viewed`, {}),

  /** Clears the board's unseen badge in one call; `viewed` is how many flipped. */
  markAllBoardTasksViewed: (boardId: string) =>
    post<SuccessAck & { viewed: number }>(`/boards/${boardId}/tasks/viewed-all`, {}),

  getAllBoardsAdmin: () => get<AdminBoardListItem[]>('/boards/all'),

  createBoard: (
    name?: string,
    workflow?: BoardWorkflow,
    filters?: Record<string, unknown>,
    skillLoading?: Board['skillLoading']
  ) => post<Board>('/boards', { name, workflow, filters, skillLoading }),

  // NULLABLE: updateBoard() ends in `return result.rows[0] || null`
  // (api/src/services/database/boards.ts:185) and short-circuits to getBoardById
  // when the patch sets no column (:174); routes/boards.ts:190 res.json()s that
  // straight through with no guard.
  updateBoard: (id: string, updates: BoardUpdateInput) =>
    put<Board | null>(`/boards/${id}`, updates),

  // Same unguarded updateBoard() result (routes/boards.ts:214).
  updateBoardWorkflow: (id: string, workflow: BoardWorkflow) =>
    put<Board | null>(`/boards/${id}/workflow`, workflow),

  deleteBoard: (id: string) => del<SuccessAck>(`/boards/${id}`),

  // Campaign publishing and access are scoped to the project.
  getSocialChannels: (projectId: string) =>
    get<{ channels: SocialChannel[]; previewOnly: boolean }>(`/projects/${projectId}/social`),
  updateSocialChannel: (projectId: string, provider: SocialProvider, update: SocialChannelUpdate) =>
    put<unknown>(`/projects/${projectId}/social/${provider}`, update),
  disconnectSocialChannel: (projectId: string, provider: SocialProvider) =>
    del<unknown>(`/projects/${projectId}/social/${provider}`),
  resolveSocialDelivery: (
    projectId: string,
    provider: SocialProvider,
    clipId: string,
    decision: 'published' | 'retry'
  ) => post<unknown>(`/projects/${projectId}/social/${provider}/resolve`, { clipId, decision }),

  // Board plugins
  getBoardPlugins: (boardId: string) => get<BoardPluginsResponse>(`/boards/${boardId}/plugins`),

  // Same unguarded updateBoard() result (routes/boards.ts:259). The
  // already-assigned short-circuit (:256) returns the board it loaded instead,
  // which is never null.
  assignBoardPlugin: (boardId: string, pluginId: string) =>
    post<Board | null>(`/boards/${boardId}/plugins/assign`, { pluginId }),

  // Same unguarded updateBoard() result (routes/boards.ts:276).
  removeBoardPlugin: (boardId: string, pluginId: string) =>
    post<Board | null>(`/boards/${boardId}/plugins/remove`, { pluginId }),

  // Board sharing
  getBoardShares: (boardId: string) => get<BoardShare[]>(`/boards/${boardId}/shares`),

  // `permission` carries the same request-side tail as UserCreateInput.role: the
  // zod enum is the real gate, ShareBoardModal holds the select value as a string.
  shareBoardWith: (
    boardId: string,
    username: string,
    permission: BoardPermission | (string & {})
  ) => post<BoardShareMutationResult>(`/boards/${boardId}/shares`, { username, permission }),

  updateBoardShare: (
    boardId: string,
    userId: string,
    permission: BoardPermission | (string & {})
  ) => put<BoardShareMutationResult>(`/boards/${boardId}/shares/${userId}`, { permission }),

  removeBoardShare: (boardId: string, userId: string) =>
    del<SuccessAck>(`/boards/${boardId}/shares/${userId}`),

  getBoardUsers: () => get<UserDirectoryEntry[]>('/boards/users'),

  // Project task stats
  getProjectTaskStats: (project: string) =>
    get<ProjectTaskStats>(`/agents/tasks/stats?project=${encodeURIComponent(project)}`),

  getProjectTimeSeries: (project: string, days = 30) =>
    get<ProjectTimeSeries>(
      `/agents/tasks/stats/timeseries?project=${encodeURIComponent(project)}&days=${days}`
    ),

  getProjectAgentTime: (project: string, days = 30) =>
    get<AgentTimeSeries>(
      `/agents/tasks/stats/agent-time?project=${encodeURIComponent(project)}&days=${days}`
    ),

  getGlobalAgentTime: (days = 30) =>
    get<AgentTimeSeries>(`/agents/tasks/stats/agent-time?days=${days}`),

  // Jira (per-agent / per-board)
  getJiraStatus: jira.status,

  connectJira: (
    agentId: string,
    domain: string,
    email: string,
    apiToken: string,
    boardId?: string
  ) =>
    post<IntegrationAck>('/jira/connect', {
      agentId,
      domain,
      email,
      apiToken,
      ...(boardId && { boardId }),
    }),

  disconnectJira: jira.disconnect,

  // WordPress (per-agent / per-board)
  getWordPressStatus: wordpress.status,

  connectWordPress: (
    agentId: string,
    siteUrl: string,
    username: string,
    applicationPassword: string,
    boardId?: string
  ) =>
    post<IntegrationAck>('/wordpress/connect', {
      agentId,
      siteUrl,
      username,
      applicationPassword,
      ...(boardId && { boardId }),
    }),

  disconnectWordPress: wordpress.disconnect,

  // AWS S3 (per-agent / per-board)
  getS3Status: s3.status,

  connectS3: (
    agentId: string,
    secretAccessKey: string,
    accessKeyId: string,
    region: string,
    boardId?: string,
    endpoint?: string
  ) =>
    post<IntegrationAck>('/s3/connect', {
      agentId,
      accessKeyId,
      secretAccessKey,
      region,
      ...(boardId && { boardId }),
      ...(endpoint && { endpoint }),
    }),

  disconnectS3: s3.disconnect,

  // Azure CLI plugin — service principal (per-agent / per-board)
  getAzureStatus: azure.status,

  connectAzure: (
    agentId: string,
    boardId: string | undefined,
    sp: { tenantId: string; clientId: string; clientSecret: string; subscriptionId?: string }
  ) =>
    post<IntegrationAck>('/azure/connect', {
      agentId,
      ...(boardId && { boardId }),
      tenantId: sp.tenantId,
      clientId: sp.clientId,
      clientSecret: sp.clientSecret,
      ...(sp.subscriptionId && { subscriptionId: sp.subscriptionId }),
    }),

  disconnectAzure: azure.disconnect,

  // Local Folder (desktop bridge — per-user, not agent/board scoped). Status
  // reflects whether THIS user's desktop app is online with a folder shared.
  getLocalFolderStatus: () => get<LocalFolderStatus>('/local-folder/status'),
  authBrowserControl: <T = AuthBrowserStatus>(input: AuthBrowserControl) =>
    post<T>('/auth-browser/control', input, { long: true }),

  // GitHub OAuth (per-agent / per-board)
  getGitHubStatus: github.status,
  getGitHubAuthUrl: github.authUrl,
  disconnectGitHub: github.disconnect,

  // Users (admin only)
  getUsers: () => get<User[]>('/users'),

  createUser: (data: UserCreateInput) => post<UserMutationResult>('/users', data),

  updateUser: (id: string, updates: UserUpdateInput) =>
    put<UserMutationResult>(`/users/${id}`, updates),

  deleteUser: (id: string) => del<SuccessAck>(`/users/${id}`),

  // New OAuth accounts awaiting admin approval (admin only). Approve/reject
  // answer 404 for an unknown id and 409 when the user is no longer pending.
  getPendingUsers: () => get<PendingUsersResponse>('/users/pending'),

  getPendingUsersCount: () => get<PendingUsersCount>('/users/pending/count'),

  // `role` omitted → the server's default ('advanced').
  approveUser: (id: string, role?: UserRole) =>
    post<UserApprovedResponse>(`/users/${id}/approve`, role ? { role } : {}),

  rejectUser: (id: string) => post<SuccessAck>(`/users/${id}/reject`, {}),

  // Impersonation (admin only)
  impersonate: (userId: string) => post<ImpersonateResponse>(`/auth/impersonate/${userId}`),

  // Hands the admin their own session back. Server-side now: the page has no
  // copy of the original token to swap in.
  stopImpersonation: () => post<SessionPayload>('/auth/stop-impersonation'),

  // LLM Configs (admin only)
  getLlmConfigs: () => get<LlmConfig[]>('/llm-configs'),

  createLlmConfig: (data: LlmConfigDraft) => post<LlmConfig>('/llm-configs', data),

  updateLlmConfig: (id: string, data: LlmConfigDraft) => put<LlmConfig>(`/llm-configs/${id}`, data),

  deleteLlmConfig: (id: string) => del<SuccessAck>(`/llm-configs/${id}`),

  // Contact form (public — no auth)
  submitContact: (data: {
    email: string;
    phone: string;
    name?: string;
    company?: string;
    message?: string;
    type: 'contact' | 'support';
  }) => post<SuccessAck & { message: string }>('/contact', data, { auth: false }),
};

// Budget
//
// Every read below takes the active project scope from the Dashboard header.
// An empty/undefined `projectId` means "All Projects" and is left off the query
// string entirely; the API treats a missing `projectId` as "no narrowing" and
// 400s on a value that is not a UUID.
const projectScopeParam = (projectId?: string | null) =>
  projectId ? `&projectId=${encodeURIComponent(projectId)}` : '';

export const fetchBudgetSummary = (days = 1, projectId?: string | null) =>
  get<BudgetSummaryResponse>(`/budget/summary?days=${days}${projectScopeParam(projectId)}`);

export const fetchBudgetByAgent = (days = 30, projectId?: string | null) =>
  get<BudgetByAgentRow[]>(`/budget/by-agent?days=${days}${projectScopeParam(projectId)}`);

export const fetchBudgetTimeline = (
  days = 7,
  groupBy: BudgetTimelineGroupBy = 'day',
  projectId?: string | null
) =>
  get<BudgetTimelinePoint[]>(
    `/budget/timeline?days=${days}&groupBy=${groupBy}${projectScopeParam(projectId)}`
  );

export const fetchBudgetDaily = (days = 30, projectId?: string | null) =>
  get<BudgetDailyPoint[]>(`/budget/daily?days=${days}${projectScopeParam(projectId)}`);

export const fetchBudgetConfig = () => get<BudgetConfig>('/budget/config');

// `Partial`, not `BudgetConfig`: the PUT body schema gives BOTH fields a zod
// `.default()` — dailyBudget 0, alertThreshold 80 (api/src/routes/budget.ts:23-24)
// — so `{}` is a valid body and comes back filled in. The dashboard genuinely
// sends a partial draft (`{ ...config }` with a null `config`).
export const updateBudgetConfig = (config: Partial<BudgetConfig>) =>
  put<BudgetConfigUpdateResponse>('/budget/config', config);

export const fetchBudgetAlerts = (projectId?: string | null) =>
  get<BudgetAlertsResponse>(
    projectId ? `/budget/alerts?projectId=${encodeURIComponent(projectId)}` : '/budget/alerts'
  );

// Analytics (board usage, task mix, errors). Same project scoping as Budget.
const analyticsQuery = (days: number, projectId?: string | null) =>
  `?days=${days}${projectScopeParam(projectId)}`;

export const fetchAnalyticsBoards = (days = 30, projectId?: string | null) =>
  get<AnalyticsBoardsResponse>(`/analytics/boards${analyticsQuery(days, projectId)}`);

export const fetchAnalyticsTasks = (days = 30, projectId?: string | null) =>
  get<AnalyticsTasksResponse>(`/analytics/tasks${analyticsQuery(days, projectId)}`);

export const fetchAnalyticsErrors = (days = 30, projectId?: string | null) =>
  get<AnalyticsErrorsResponse>(`/analytics/errors${analyticsQuery(days, projectId)}`);

export default api;

/* ── Task CRUD (board-level, uses /api/tasks/:id) ─────────────────────────── */
// Guarded (404 on a missing task), but the body is the MUTATED task, not a
// rowToTask output — see MutatedTask.
export const updateTask = (taskId: string, fields: TaskUpdateInput) =>
  put<MutatedTask>(`/tasks/${taskId}`, fields);

export const deleteTask = (taskId: string) => del<OkAck>(`/tasks/${taskId}`);

/* ── Task comments (a thread separate from the description) ─────────────── */
export const getTaskComments = (taskId: string) => get<TaskComment[]>(`/tasks/${taskId}/comments`);
export const addTaskComment = (taskId: string, text: string) =>
  post<TaskComment>(`/tasks/${taskId}/comments`, { text });
export const deleteTaskComment = (taskId: string, commentId: string) =>
  del<OkAck>(`/tasks/${taskId}/comments/${commentId}`);

/* ── Task costs (tokens, spend and agent time attributed to the task) ────── */
export const getTaskCosts = (taskId: string) => get<TaskCostSummary>(`/tasks/${taskId}/costs`);
/** Native agentic loop indicators (sandbox agents): turns, tool calls, tokens. */
export const getTaskLoopMetrics = (taskId: string) =>
  get<TaskLoopMetrics>(`/tasks/${taskId}/loop-metrics`);

/* ── Task attachments (real files, copied onto the runner before each run) ── */
export const getTaskAttachments = (taskId: string) =>
  get<TaskAttachment[]>(`/tasks/${taskId}/attachments`);
// The file is the raw request body (api/src/routes/tasks.ts attachmentBody), so
// this cannot go through `post`, which JSON-encodes.
export const uploadTaskAttachment = (taskId: string, file: File) =>
  apiFetch(`${API_BASE}/tasks/${taskId}/attachments?filename=${encodeURIComponent(file.name)}`, {
    method: 'POST',
    headers: {
      ...getHeaders(),
      'Content-Type': file.type || 'application/octet-stream',
    },
    body: file,
    signal: AbortSignal.timeout(LONG_TIMEOUT_MS),
  }).then(res => handleResponse<TaskAttachment>(res));
export const deleteTaskAttachment = (taskId: string, attachmentId: string) =>
  del<OkAck>(`/tasks/${taskId}/attachments/${attachmentId}`);
/** Same-origin download link; the session cookie authenticates it. */
export const taskAttachmentUrl = (taskId: string, attachmentId: string) =>
  `${API_BASE}/tasks/${taskId}/attachments/${attachmentId}`;

export const clearTaskStopped = (taskId: string) => patch<OkAck>(`/tasks/${taskId}/clear-stopped`);

/** Re-enter the column an errored task failed in, replaying its on_enter workflow. */
export const retryTask = (taskId: string) => post<MutatedTask>(`/tasks/${taskId}/retry`);

/* ── Reorder tasks within a column ──────────────────────────────────── */
export const reorderTasks = (orderedIds: string[]) =>
  put<OkAck & { count: number }>('/tasks/reorder', { orderedIds });

/* ── Recurring rules ──────────────────────────────────────────────────────── */
// A rule is a task row the board never shows (api NOT_TEMPLATE filter); these
// are the only routes that return one. `recentRuns` and `nextRunAt` are
// computed server-side — the panel cannot derive them from the rule alone.

/** One run of a rule, as summarised on the rule itself. */
export interface TaskTemplateRun {
  id: string;
  occurrenceSeq: number | null;
  status: TaskStatus;
  createdAt: string;
  completedAt: string | null;
  error: string | null;
}

/** A recurring rule plus what the panel needs to describe its schedule. */
export interface TaskTemplate extends Task {
  agentName: string | null;
  /** ISO 8601, or null when the rule carries no usable reference timestamp. */
  nextRunAt: string | null;
  /** Runs not yet in a terminal column — what `onOverlap: 'skip'` waits on. */
  unfinishedRuns: number;
  recentRuns: TaskTemplateRun[];
}

export const getTaskTemplates = (boardId?: string | null) =>
  get<TaskTemplate[]>(`/tasks/templates${boardId ? `?board_id=${boardId}` : ''}`);

export const getTaskTemplateRuns = (templateId: string, limit = 50) =>
  get<Task[]>(`/tasks/templates/${templateId}/runs?limit=${limit}`);

/** Editing the schedule. `recurrence: { enabled: false }` deletes the rule and
 * answers `{ ok: true, deleted: true }` instead of the updated rule. */
export const updateTaskTemplate = (
  templateId: string,
  body: { title?: string | null; description?: string | null; recurrence?: TaskRecurrenceInput }
) => put<TaskTemplate | (OkAck & { deleted: true })>(`/tasks/templates/${templateId}`, body);

/** Starts one extra run now WITHOUT moving the schedule. */
export const runTaskTemplate = (templateId: string) =>
  post<Task>(`/tasks/templates/${templateId}/run`);

/** Stops the rule. The runs it already spawned are kept. */
export const deleteTaskTemplate = (templateId: string) =>
  del<OkAck>(`/tasks/templates/${templateId}`);

/* ── Soft-delete management ──────────────────────────────────────────────── */
// The only route where Task.deletedAt / deletedBy are actually populated.
export const getDeletedTasks = () => get<Task[]>('/tasks/deleted');

export const restoreTask = (taskId: string) => post<Task>(`/tasks/${taskId}/restore`);

export const hardDeleteTask = (taskId: string) => del<OkAck>(`/tasks/${taskId}/permanent`);

/* ── Commit diff ──────────────────────────────────────────────────────────── */
export const getCommitDiff = (taskId: string, hash: string) =>
  get<CommitDiff>(`/tasks/${taskId}/commits/${hash}/diff`);
