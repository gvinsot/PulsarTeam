// ─── RunnerExecutionProvider: HTTP-based execution backend ──────────────────
//
// Generic HTTP provider that talks to a runner-service instance (any
// RUNNER_TYPE — claude-code, openclaw, hermes, opencode, sandbox).
//
// All backend-specific logic (CLI flags, stream parsing, OAuth, etc.) is
// handled by the runner-service itself; this provider is a thin HTTP shim
// over /exec-shell, /projects/ensure, ...

import {
  ExecutionProvider,
  GitCredentials,
  type BackgroundCommandOutput,
  type BackgroundCommandStatus,
  type TaskFileRef,
  type TextRead,
  type TextReadResult,
  type TextReader,
  type SearchFilesOptions,
  type SearchFilesResult,
  type GlobOptions,
  type GlobResult,
  clampInt,
  ROOT_TREE_LIMIT,
  SEARCH_DEFAULT_RESULTS,
  SEARCH_MAX_RESULTS,
  SEARCH_MAX_CONTEXT,
  GLOB_DEFAULT_LIMIT,
  GLOB_MAX_LIMIT,
} from './executionProvider.js';
import { globToRegExpSource } from '../codeSearch/pathFilter.js';
import { readSecret } from '../../secrets.js';
import { errorMessage } from '../../lib/errors.js';
import { buildRepoCloneUrl } from '../repoUrl.js';
import { redactSecrets } from '../secretFilter.js';
import { FsError, isFsErrorCode, type EditFileResult } from './fsErrors.js';

interface SecondaryRepo {
  provider?: string;
  fullName: string;
}

interface AgentEntry {
  project: string | null;
  ready: boolean;
  /** Epoch ms of the last successful /projects/ensure call for this project. */
  lastEnsuredAt?: number;
  /** Signature of the secondary-repo keep-set last sent to the runner, so a
   *  change in secondaries forces a re-ensure even when the primary is stable. */
  secondarySig?: string;
}

interface FileTreeCacheEntry {
  project: string | null;
  tree: string | null;
  timestamp: number;
}

interface RunnerOptions {
  baseUrl?: string;
  apiKey?: string;
}

/**
 * How long a successful /projects/ensure result is trusted before we re-issue
 * the call for the same (agent, project), avoiding repeated preparation and
 * filesystem scans for every tool batch.
 */
const ENSURE_PROJECT_TTL_MS = 60_000;

/**
 * Native file API (ADR sandbox-agentic-loop lot 4 §13). A runner that serves
 * `/fs/read|write|edit|list|glob|grep` lists this in `GET /health`
 * `capabilities`; older runners do not, and the provider falls back to the
 * `sh` commands it used to build. `RUNNER_NATIVE_FS=0` forces the fallback.
 */
export const FS_CAPABILITY = 'fs/v1';
export const FS_READ_LINES_CAPABILITY = 'fs/read-lines/v1';
const MAX_BATCH_READS = 6;

interface PendingRead {
  request: TextRead;
  resolve: (value: TextReadResult | Promise<TextReadResult>) => void;
  reject: (error: unknown) => void;
}

type ReadManyItem = ({ ok: true } & TextReadResult) | ({ ok: false } & FsErrorBody);
/** How long a /health capability probe is trusted (runners get redeployed). */
const FS_PROBE_TTL_MS = 5 * 60_000;
/** A failed probe (runner unreachable) is retried sooner. */
const FS_PROBE_ERROR_TTL_MS = 30_000;

/** Returned by `_fs()` when the call must be served by the shell fallback. */
const FS_FALLBACK = Symbol('fs-fallback');
type FsFallback = typeof FS_FALLBACK;

interface FsReadResponse {
  content: string;
  encoding: 'utf-8' | 'base64';
  size: number;
}
interface FsListResponse {
  entries: string[];
  text: string;
  truncated: boolean;
}
interface FsGrepResponse {
  text: string;
  truncated: boolean;
}
interface FsGlobResponse {
  matches: string[];
  truncated: boolean;
}
interface FsErrorBody {
  ok?: boolean;
  error?: { code?: unknown; message?: unknown; [key: string]: unknown };
}

/** Ceiling of one synchronous /exec-shell (runner's EXEC_SHELL_MAX_TIMEOUT_S). */
const EXEC_MAX_TIMEOUT_S = 1800;

// ── search_files / glob shell fallbacks (runner without /fs) ─────────────────
//
// Used when the runner predates the native file API. Both prefer ripgrep
// (`.gitignore` honoured) and fall back to grep/find; .git and node_modules are
// excluded either way. `sh` is the provider's single-quote escaper.

/** `rg …` (else `grep …`) for search_files; output is grep -n style. */
export function buildSearchCommand(
  include: string,
  query: string,
  opts: SearchFilesOptions & { contextLines: number; maxResults: number },
  sh: (s: string) => string
): string {
  const rg = ['rg', '--no-config', '--color', 'never', '--sort', 'path', '--hidden'];
  rg.push('--no-require-git', '--no-heading', '--with-filename', '--line-number');
  rg.push('--max-columns', '500', '--max-columns-preview');
  const grep = ['grep', '-r', '-n', '-I', '--exclude-dir=.git', '--exclude-dir=node_modules'];
  // rg: the include glob goes first, the exclusions after it (last match wins).
  if (include !== '*') {
    rg.push('--glob', sh(include));
    grep.push(`--include=${sh(include)}`);
  }
  rg.push('--glob', sh('!.git'), '--glob', sh('!node_modules'));
  if (!opts.caseSensitive) {
    rg.push('--ignore-case');
    grep.push('-i');
  } else {
    rg.push('--case-sensitive');
  }
  if (opts.regex === false) {
    rg.push('--fixed-strings');
    grep.push('-F');
  } else {
    grep.push('-E');
  }
  if (opts.filesOnly) {
    rg.push('--files-with-matches');
    grep.push('-l');
  } else if (opts.contextLines > 0) {
    rg.push('--context', String(opts.contextLines));
    grep.push('-C', String(opts.contextLines));
  }
  const tail = `-- ${sh(query)} .`;
  const lineCap =
    opts.filesOnly || !opts.contextLines
      ? opts.maxResults
      : opts.maxResults * (2 * opts.contextLines + 2);
  // One extra line tells the caller the output was truncated.
  return (
    `{ if command -v rg >/dev/null 2>&1; then ${rg.join(' ')} ${tail}; ` +
    `else ${grep.join(' ')} ${tail}; fi; } 2>/dev/null | head -n ${lineCap + 1}`
  );
}

/** Lists every file below `dir` (rg --files, else find), `<mtime> <path>` with `withMtime`. */
export function buildGlobListCommand(
  dir: string,
  withMtime: boolean,
  sh: (s: string) => string
): string {
  const rg =
    `rg --files --no-config --hidden --no-require-git --glob ${sh('!.git')} ` +
    `--glob ${sh('!node_modules')} .`;
  const rgOut = withMtime ? `${rg} -0 | xargs -0 -r stat -c '%Y %n' --` : rg;
  const find =
    `find . \\( -name .git -o -name node_modules \\) -prune -o -type f ` +
    (withMtime ? `-printf '%T@ %p\\n'` : '-print');
  return (
    `cd ${sh(dir)} && { if command -v rg >/dev/null 2>&1; then ${rgOut}; ` +
    `else ${find}; fi; } 2>/dev/null | head -n 200000`
  );
}

export class RunnerExecutionProvider extends ExecutionProvider {
  baseUrl: string;
  apiKey: string;
  _agents: Map<string, AgentEntry>;
  _fileTreeCache: Map<string, FileTreeCacheEntry>;
  ownerIds: Map<string, string>;
  /** Git credentials per agent, forwarded to the runner on /projects/ensure. */
  gitCredentials: Map<string, GitCredentials>;
  /** Per-agent permissions, forwarded as X-Agent-Permissions on every call so
   *  the runner enforces shellAccess / internetAccess / restrictedPaths even
   *  for backends with no LLM (sandbox) or no per-agent permission cache. */
  permissions: Map<string, any>;
  /** Per-agent resolved LLM config, forwarded as X-LLM-Config so CLI backends
   *  that wrap multi-provider tools (opencode, openclaw, ...) can configure
   *  the underlying CLI with the agent's selected provider/model/apiKey
   *  instead of falling back to the static RUNNER_MODEL env. */
  llmConfigs: Map<string, any>;
  /** Per-agent task-scoped secondary repos — extra repos cloned alongside the
   *  primary `project` and preserved (not pruned) by the runner. Sent on EVERY
   *  /projects/ensure so frequent primary-only ensures don't wipe them. */
  secondaryRepos: Map<string, SecondaryRepo[]>;
  /** Why the last /projects/ensure failed, per agent. Cleared by a success. */
  preparationErrors: Map<string, string>;
  /** Cached /health capability probe for the native file API. */
  _fsSupport: { value: boolean; readLines?: boolean; expiresAt: number } | null = null;
  _fsProbe: Promise<boolean> | null = null;

  constructor(options: RunnerOptions = {}) {
    super();
    this.baseUrl = options.baseUrl || '';
    this.apiKey = options.apiKey || readSecret('CODER_API_KEY');
    this._agents = new Map();
    this._fileTreeCache = new Map();
    this.ownerIds = new Map();
    this.gitCredentials = new Map();
    this.permissions = new Map();
    this.llmConfigs = new Map();
    this.secondaryRepos = new Map();
    this.preparationErrors = new Map();
  }

  /**
   * Associate an owner ID with an agent so all HTTP requests include X-Owner-Id.
   */
  setOwner(agentId: string, ownerId: string): void {
    if (ownerId) this.ownerIds.set(agentId, ownerId);
  }

  /**
   * Associate (or clear) per-agent git credentials. Stored in-memory only —
   * forwarded to the runner-service on the next ensureProject/switchProject
   * call so the runner can install them in the agent's HOME.
   */
  setGitCredentials(agentId: string, creds: GitCredentials | null): void {
    if (!agentId) return;
    const previous = this.gitCredentials.get(agentId);
    if (previous?.token !== creds?.token) {
      const entry = this._agents.get(agentId);
      if (entry) entry.lastEnsuredAt = 0;
    }
    if (creds && creds.token) {
      this.gitCredentials.set(agentId, creds);
    } else {
      this.gitCredentials.delete(agentId);
    }
  }

  /**
   * Set (or clear with null/empty) the agent's task-scoped secondary repos.
   * Held in-memory and forwarded to the runner on every /projects/ensure so the
   * runner clones them alongside the primary and preserves their working trees.
   */
  setSecondaryRepos(agentId: string, repos: SecondaryRepo[] | null): void {
    if (!agentId) return;
    if (Array.isArray(repos) && repos.length > 0) {
      this.secondaryRepos.set(
        agentId,
        repos.filter(r => r && r.fullName)
      );
    } else {
      this.secondaryRepos.delete(agentId);
    }
  }

  /**
   * Push the agent's git plugin credentials to the runner WITHOUT cloning a
   * project. Used when an agent has a GitHub plugin connected (at agent or
   * board level) but no project pinned — the CLI runner still needs the token
   * in `~/.git-credentials` (and mirrored into `GITHUB_TOKEN`/`GH_TOKEN`) so
   * the LLM's tooling authenticates as soon as it decides to interact with
   * GitHub (clone, `gh pr create`, octokit, ...).
   *
   * Installing is best-effort; revocation failures propagate so callers
   * cannot treat a stale runner as successfully cleared.
   */
  async installGitCredentials(agentId: string, creds: GitCredentials | null = null): Promise<void> {
    if (!agentId) return;
    this.setGitCredentials(agentId, creds);
    const effective = (this.gitCredentials.get(agentId) || null) as
      (GitCredentials & { login?: string | null }) | null;
    try {
      const res = await this._fetch(`${this.baseUrl}/credentials/git`, {
        method: 'POST',
        headers: this._headers(agentId),
        body: JSON.stringify({
          git_credentials: effective?.token
            ? {
                provider: effective.provider || 'github',
                token: effective.token,
                username: effective.username || effective.login || null,
              }
            : null,
        }),
        signal: AbortSignal.timeout(60_000),
      });
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok || data?.status !== 'success') {
        throw new Error('Runner credential synchronization failed');
      }
    } catch (err: any) {
      if (!effective?.token) throw err;
      console.warn(
        `🤖 [Runner] installGitCredentials failed for agent ${agentId.slice(0, 8)}: ${err.message}`
      );
    }
  }

  /**
   * Associate (or clear) per-agent permissions. Forwarded to the runner on
   * every HTTP call via X-Agent-Permissions so shellAccess / internetAccess /
   * restrictedPaths are enforced even by the sandbox backend.
   */
  setPermissions(agentId: string, permissions: any | null): void {
    if (!agentId) return;
    if (permissions && typeof permissions === 'object') {
      this.permissions.set(agentId, permissions);
    } else {
      this.permissions.delete(agentId);
    }
  }

  /**
   * Associate (or clear) the agent's resolved LLM config. Only a small
   * subset of fields is forwarded — provider, model, apiKey, endpoint —
   * so the runner can configure its CLI without leaking unrelated data.
   */
  setLlmConfig(agentId: string, llmConfig: any | null): void {
    if (!agentId) return;
    if (llmConfig && typeof llmConfig === 'object') {
      const minimal = {
        provider: llmConfig.provider || null,
        model: llmConfig.model || null,
        apiKey: llmConfig.apiKey || null,
        endpoint: llmConfig.endpoint || null,
        reasoningEffort: llmConfig.reasoningEffort || null,
      };
      this.llmConfigs.set(agentId, minimal);
    } else {
      this.llmConfigs.set(agentId, null);
    }
  }

  // ── ExecutionProvider interface ───────────────────────────────────────

  async ensureProject(
    agentId: string,
    project: string | null = null,
    gitUrl: string | null = null,
    gitCredentials: GitCredentials | null = null
  ): Promise<void> {
    this.setGitCredentials(agentId, gitCredentials);

    if (project && !gitUrl) {
      throw new Error('A git URL is required to prepare a project');
    }

    // Resolve the task-scoped secondary repos to clone alongside the primary.
    // Each resolves to a github HTTPS URL (the same creds cover them all). The
    // signature feeds the debounce so adding/removing a secondary forces a
    // re-ensure even when the primary is unchanged.
    const keepSet = (this.secondaryRepos.get(agentId) || []).filter(r => r && r.fullName);
    const secondaryPayload = keepSet
      .map(r => ({
        provider: r.provider || 'github',
        full_name: r.fullName,
        git_url: buildRepoCloneUrl(r.fullName),
      }))
      .filter((r): r is { provider: string; full_name: string; git_url: string } => !!r.git_url);
    const secondarySig = JSON.stringify(secondaryPayload.map(r => r.full_name).sort());

    // Debounce: if the same (agent, project, secondary set) was successfully
    // ensured very recently, skip the HTTP round-trip. Existing working copies
    // are preserved unchanged by the runner.
    const existing = this._agents.get(agentId);
    if (
      existing &&
      existing.ready &&
      existing.project === project &&
      existing.secondarySig === secondarySig &&
      existing.lastEnsuredAt &&
      Date.now() - existing.lastEnsuredAt < ENSURE_PROJECT_TTL_MS
    ) {
      return;
    }

    console.log(
      `🤖 [Runner] ensureProject(agent=${agentId.slice(0, 8)}, project=${project || 'none'}, gitUrl=${gitUrl ? 'yes' : 'no'}, secondaries=${secondaryPayload.length})`
    );

    try {
      const creds = (this.gitCredentials.get(agentId) || null) as
        (GitCredentials & { login?: string | null }) | null;
      const body: any = { project, git_url: gitUrl };
      if (creds && creds.token) {
        body.git_credentials = {
          provider: creds.provider || 'github',
          token: creds.token,
          username: creds.username || creds.login || null,
        };
      }
      if (secondaryPayload.length > 0) body.secondary_repos = secondaryPayload;
      const res = await this._fetch(`${this.baseUrl}/projects/ensure`, {
        method: 'POST',
        headers: this._headers(agentId),
        body: JSON.stringify(body),
        // Generous bound: the runner's first clone of a large repo (its own
        // 120s git timeout + per-agent lock waits + chown) can take minutes.
        signal: AbortSignal.timeout(300_000),
      });
      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        throw new Error(
          `projects/ensure failed (${res.status})${errBody ? `: ${errBody.slice(0, 200)}` : ''}`
        );
      }
      const data: any = await res.json();
      if (data.status === 'error') {
        throw new Error(data.error || 'Project ensure failed');
      }
      this._agents.set(agentId, { project, ready: true, lastEnsuredAt: Date.now(), secondarySig });
      this.preparationErrors.delete(agentId);
      console.log(`🤖 [Runner] Project "${project}" ready for agent ${agentId.slice(0, 8)}`);

      await this.refreshFileTree(agentId);
    } catch (err: any) {
      console.error(`🤖 [Runner] ensureProject failed: ${err.message}`);
      this.preparationErrors.set(agentId, redactSecrets(errorMessage(err)).slice(0, 500));
      throw err;
    }
  }

  getPreparationError(agentId: string): string | null {
    return this.preparationErrors.get(agentId) ?? null;
  }

  async switchProject(
    agentId: string,
    newProject: string,
    gitUrl: string | null = null,
    gitCredentials: GitCredentials | null = null
  ): Promise<void> {
    this.setGitCredentials(agentId, gitCredentials);
    this._fileTreeCache.delete(agentId);
    // Force a re-ensure even if the TTL hasn't elapsed: the caller explicitly
    // wants a project switch.
    const entry = this._agents.get(agentId);
    if (entry) entry.lastEnsuredAt = 0;
    await this.ensureProject(agentId, newProject, gitUrl, gitCredentials);
    // The runner atomically invalidates its PTY when the primary cwd changes.
    // Conversation history is switched by the caller after preparation succeeds.
  }

  async destroySandbox(agentId: string): Promise<void> {
    this._agents.delete(agentId);
    this._fileTreeCache.delete(agentId);
    this.ownerIds.delete(agentId);
    this.gitCredentials.delete(agentId);
    this.permissions.delete(agentId);
    this.llmConfigs.delete(agentId);
    this.secondaryRepos.delete(agentId);
    this.preparationErrors.delete(agentId);
    console.log(`🗑️  [Runner] Cleared state for agent ${agentId.slice(0, 8)}`);
  }

  async destroyAll(): Promise<void> {
    this._agents.clear();
    this._fileTreeCache.clear();
    this.ownerIds.clear();
    this.gitCredentials.clear();
    this.permissions.clear();
    this.llmConfigs.clear();
    this.secondaryRepos.clear();
    this.preparationErrors.clear();
    console.log('🗑️  [Runner] Cleared all agent states');
  }

  async closeTerminalSession(agentId: string): Promise<boolean> {
    const res = await this._fetch(
      `${this.baseUrl}/terminal/sessions/${encodeURIComponent(agentId)}`,
      {
        method: 'DELETE',
        headers: this._headers(agentId),
        signal: AbortSignal.timeout(5000),
      }
    );
    if (res.status === 404) return false;
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(
        `terminal session close failed (${res.status})${body ? `: ${body.slice(0, 200)}` : ''}`
      );
    }
    const data: any = await res.json().catch(() => ({}));
    return Boolean(data.closed);
  }

  async interruptTerminalSession(agentId: string): Promise<boolean> {
    const res = await this._fetch(
      `${this.baseUrl}/terminal/sessions/${encodeURIComponent(agentId)}/interrupt`,
      {
        method: 'POST',
        headers: this._headers(agentId),
        signal: AbortSignal.timeout(5000),
      }
    );
    if (res.status === 404) return false;
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(
        `terminal session interrupt failed (${res.status})${body ? `: ${body.slice(0, 200)}` : ''}`
      );
    }
    const data: any = await res.json().catch(() => ({}));
    return Boolean(data.interrupted);
  }

  /**
   * Fetch the runner-side shared-PTY session status for an agent, or null if
   * there's no session (404) or the runner is unreachable. The status carries
   * `auth_error` (a latched CLI auth-failure message) which the workflow uses
   * to fail a terminal-driven task instead of treating the silent CLI as done.
   */
  async getTerminalSession(agentId: string): Promise<any | null> {
    try {
      const res = await this._fetch(
        `${this.baseUrl}/terminal/sessions/${encodeURIComponent(agentId)}`,
        {
          method: 'GET',
          headers: this._headers(agentId),
          signal: AbortSignal.timeout(5000),
        }
      );
      if (res.status === 404) return null;
      if (!res.ok) return null;
      return await res.json().catch(() => null);
    } catch {
      return null;
    }
  }

  async getTerminalOutput(agentId: string): Promise<string | null> {
    try {
      const res = await this._fetch(
        `${this.baseUrl}/terminal/sessions/${encodeURIComponent(agentId)}/output`,
        { headers: this._headers(agentId), signal: AbortSignal.timeout(5000) }
      );
      if (!res.ok) return null;
      const data = await res.json();
      return typeof data?.output === 'string' ? data.output.slice(-16000) : null;
    } catch {
      return null;
    }
  }

  async sendTerminalInput(
    agentId: string,
    input: string,
    options: { submit?: boolean } = {}
  ): Promise<boolean> {
    if (!input) return false;
    const res = await this._fetch(
      `${this.baseUrl}/terminal/sessions/${encodeURIComponent(agentId)}/input`,
      {
        method: 'POST',
        headers: this._headers(agentId),
        body: JSON.stringify({
          input,
          submit: options.submit !== false,
          bracketed_paste: true,
        }),
        // The runner blocks this call until the TUI is input-ready (the
        // PTY-is-free gate, up to ~45s for a fresh session) before pasting, so
        // the client timeout must comfortably exceed that window.
        signal: AbortSignal.timeout(90_000),
      }
    );
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(
        `terminal input failed (${res.status})${body ? `: ${body.slice(0, 200)}` : ''}`
      );
    }
    const data: any = await res.json().catch(() => ({}));
    return data.status === 'success';
  }

  hasEnvironment(agentId: string): boolean {
    return this._agents.has(agentId);
  }

  getProject(agentId: string): string | null {
    return this._agents.get(agentId)?.project || null;
  }

  getFileTree(agentId: string): string | null {
    const cached = this._fileTreeCache.get(agentId);
    if (!cached) return null;
    const entry = this._agents.get(agentId);
    if (!entry || entry.project !== cached.project) return null;
    return cached.tree;
  }

  async refreshFileTree(agentId: string): Promise<void> {
    const entry = this._agents.get(agentId);
    if (!entry || !entry.project) return;

    try {
      const native = await this._fs<FsListResponse>(agentId, 'list', {
        path: '.',
        limit: ROOT_TREE_LIMIT,
      });
      const stdout =
        native !== FS_FALLBACK
          ? native.text
          : (await this._execShell(agentId, `ls -1F . | head -${ROOT_TREE_LIMIT}`, 10)).stdout;
      const lines = stdout
        .trim()
        .split('\n')
        .filter(l => l);
      if (lines.length === 0) {
        this._fileTreeCache.set(agentId, {
          project: entry.project,
          tree: null,
          timestamp: Date.now(),
        });
        return;
      }
      const tree = lines.join('\n');
      this._fileTreeCache.set(agentId, { project: entry.project, tree, timestamp: Date.now() });
      console.log(
        `🌳 [Runner] File tree cached for agent ${agentId.slice(0, 8)} (${lines.length} entries)`
      );
    } catch (err: any) {
      console.warn(
        `⚠️  [Runner] Failed to generate file tree for ${agentId.slice(0, 8)}: ${err.message}`
      );
    }
  }

  // ── File operations ───────────────────────────────────────────────────

  async readFile(agentId: string, filePath: string): Promise<string> {
    const res = await this._fs<FsReadResponse>(agentId, 'read', { path: filePath });
    if (res !== FS_FALLBACK) return res.content;
    const { stdout } = await this._execShell(agentId, `cat ${this._sh(filePath)}`, 10);
    return stdout;
  }

  /** Group only synchronous submissions from the same read-only tool batch.
   * Never keep a queue on the provider shared by agents or across writes. */
  createTextReader(agentId: string): TextReader {
    let pending: PendingRead[] = [];
    return request =>
      new Promise((resolve, reject) => {
        if (pending.length === MAX_BATCH_READS) pending = [];
        const group = pending;
        group.push({ request, resolve, reject });
        if (group.length === 1) {
          const project = this.getProject(agentId);
          queueMicrotask(() => {
            if (pending === group) pending = [];
            this.dispatchReads(agentId, project, group).catch(error => {
              for (const read of group) read.reject(error);
            });
          });
        }
      });
  }

  private async dispatchReads(
    agentId: string,
    project: string | null,
    group: PendingRead[]
  ): Promise<void> {
    const checkProject = () => {
      if (this.getProject(agentId) !== project) {
        throw new FsError('NO_WORKSPACE', 'Project changed during file read');
      }
    };
    const ranged = (await this._fsAvailable()) && this._fsSupport?.readLines;
    checkProject();
    const single = async (request: TextRead): Promise<TextReadResult> => {
      checkProject();
      if (ranged && this._fsSupport?.readLines) {
        const result = await this._fs<TextReadResult>(agentId, 'read', { ...request });
        if (result !== FS_FALLBACK) return result;
        checkProject();
      }
      return { content: await this.readFile(agentId, request.path) };
    };

    const batch =
      ranged && group.length > 1
        ? await this._fs<{ results: ReadManyItem[] }>(agentId, 'read-many', {
            reads: group.map(r => r.request),
          })
        : FS_FALLBACK;
    if (batch === FS_FALLBACK) {
      for (const read of group) read.resolve(single(read.request));
      return;
    }
    if (!Array.isArray(batch.results) || batch.results.length !== group.length) {
      throw new FsError('IO_ERROR', 'Invalid read-many response');
    }
    batch.results.forEach((item, index) => {
      const read = group[index];
      if (item.ok) {
        read.resolve(item);
      } else if (item.error?.code === 'TOO_LARGE') {
        // The helper caps each batch member at 64 KiB. Only this file
        // needs a separate ranged request with the normal file size limit.
        read.resolve(single(read.request));
      } else {
        const { code, message, ...details } = item.error ?? {};
        read.reject(
          new FsError(isFsErrorCode(code) ? code : 'IO_ERROR', String(message ?? code), details)
        );
      }
    });
  }

  async readFileBase64(agentId: string, filePath: string): Promise<string> {
    const res = await this._fs<FsReadResponse>(agentId, 'read', {
      path: filePath,
      encoding: 'base64',
    });
    if (res !== FS_FALLBACK) return res.content;
    return super.readFileBase64(agentId, filePath);
  }

  async writeFile(agentId: string, filePath: string, content: string): Promise<void> {
    const res = await this._fs(agentId, 'write', { path: filePath, content });
    if (res !== FS_FALLBACK) return;
    const dirPath = filePath.substring(0, filePath.lastIndexOf('/'));
    if (dirPath) {
      await this._execShell(agentId, `mkdir -p ${this._sh(dirPath)}`, 10);
    }
    const b64 = Buffer.from(content).toString('base64');
    await this._execShell(agentId, `echo '${b64}' | base64 -d > ${this._sh(filePath)}`, 30);
  }

  async appendFile(agentId: string, filePath: string, content: string): Promise<void> {
    const res = await this._fs(agentId, 'write', { path: filePath, content, append: true });
    if (res !== FS_FALLBACK) return;
    const dirPath = filePath.substring(0, filePath.lastIndexOf('/'));
    if (dirPath) {
      await this._execShell(agentId, `mkdir -p ${this._sh(dirPath)}`, 10);
    }
    const b64 = Buffer.from(content).toString('base64');
    await this._execShell(agentId, `echo '${b64}' | base64 -d >> ${this._sh(filePath)}`, 30);
  }

  /** Atomic on the runner (temp file + rename); read+write fallback otherwise. */
  async editFile(
    agentId: string,
    filePath: string,
    oldString: string,
    newString: string,
    replaceAll = false
  ): Promise<EditFileResult> {
    const res = await this._fs<EditFileResult>(agentId, 'edit', {
      path: filePath,
      old_string: oldString,
      new_string: newString,
      replace_all: replaceAll,
    });
    if (res !== FS_FALLBACK) {
      return { path: res.path, replacements: res.replacements, diff: res.diff };
    }
    return super.editFile(agentId, filePath, oldString, newString, replaceAll);
  }

  async listDir(agentId: string, dirPath: string): Promise<string> {
    const res = await this._fs<FsListResponse>(agentId, 'list', { path: dirPath, limit: 200 });
    if (res !== FS_FALLBACK) return res.text;
    const { stdout } = await this._execShell(
      agentId,
      `ls -1F ${this._sh(dirPath)} | head -200`,
      10
    );
    return stdout;
  }

  /**
   * search_files (ADR lot 3 §7). Runner `/fs/grep` (ripgrep, Python walk if
   * the image lacks it), else a shell `rg … || grep …`. `.git` and
   * `node_modules` are skipped either way; rg also honours `.gitignore`.
   */
  async searchFiles(
    agentId: string,
    pattern: string,
    query: string,
    opts: SearchFilesOptions = {}
  ): Promise<SearchFilesResult> {
    const include = pattern && pattern.trim() ? pattern.trim() : '*';
    const maxResults = clampInt(opts.maxResults, SEARCH_DEFAULT_RESULTS, 1, SEARCH_MAX_RESULTS);
    const contextLines = opts.filesOnly ? 0 : clampInt(opts.contextLines, 0, 0, SEARCH_MAX_CONTEXT);
    const res = await this._fs<FsGrepResponse>(agentId, 'grep', {
      query,
      include,
      path: '.',
      regex: opts.regex !== false,
      case_sensitive: opts.caseSensitive === true,
      context_lines: contextLines,
      files_only: opts.filesOnly === true,
      max_results: maxResults,
    });
    if (res !== FS_FALLBACK) return { text: res.text, truncated: res.truncated };

    const { stdout } = await this._execShell(
      agentId,
      buildSearchCommand(include, query, { ...opts, contextLines, maxResults }, s => this._sh(s)),
      30
    );
    // The shell path caps output lines, not matches: a context group takes up
    // to 2*context+2 lines (the hits, the context and the `--` separator).
    const lineCap =
      opts.filesOnly || !contextLines ? maxResults : maxResults * (2 * contextLines + 2);
    const lines = stdout.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    const truncated = lines.length > lineCap;
    const kept = truncated ? lines.slice(0, lineCap) : lines;
    return { text: kept.length ? kept.join('\n') + '\n' : '', truncated };
  }

  /**
   * glob (ADR lot 3 §7). Runner `/fs/glob` (`rg --files`, .gitignore honoured);
   * shell fallback lists with rg or find and filters here.
   */
  async glob(agentId: string, pattern: string, opts: GlobOptions = {}): Promise<GlobResult> {
    const dir = (opts.path || '.').replace(/\/+$/, '') || '.';
    const sort = opts.sort === 'mtime' ? 'mtime' : 'name';
    const limit = clampInt(opts.limit, GLOB_DEFAULT_LIMIT, 1, GLOB_MAX_LIMIT);
    const res = await this._fs<FsGlobResponse>(agentId, 'glob', {
      pattern,
      path: dir,
      sort,
      limit,
    });
    if (res !== FS_FALLBACK) return { matches: res.matches, truncated: res.truncated };

    const { stdout } = await this._execShell(
      agentId,
      buildGlobListCommand(dir, sort === 'mtime', s => this._sh(s)),
      30
    );
    const clean = pattern.replace(/^\.\//, '');
    const rx = new RegExp(`^${globToRegExpSource(clean)}$`);
    const basenameOnly = !clean.includes('/');
    const prefix = dir === '.' ? '' : dir.replace(/^\.\//, '') + '/';
    const found: { path: string; mtime: number }[] = [];
    for (const line of stdout.split('\n')) {
      if (!line) continue;
      let mtime = 0;
      let rel = line;
      if (sort === 'mtime') {
        const m = /^(\d+(?:\.\d+)?) (.*)$/.exec(line);
        if (!m) continue;
        mtime = Number(m[1]);
        rel = m[2];
      }
      rel = rel.replace(/^\.\//, '');
      const subject = basenameOnly ? rel.slice(rel.lastIndexOf('/') + 1) : rel;
      if (rx.test(subject)) found.push({ path: prefix + rel, mtime });
    }
    found.sort((a, b) =>
      sort === 'mtime' && a.mtime !== b.mtime ? b.mtime - a.mtime : a.path < b.path ? -1 : 1
    );
    return {
      matches: found.slice(0, limit).map(f => f.path),
      truncated: found.length > limit,
    };
  }

  // ── Task attachments (runner-service routes_task_files.py) ───────────

  async syncTaskFiles(
    agentId: string,
    taskId: string,
    files: TaskFileRef[]
  ): Promise<{ dir: string; missing: string[] }> {
    const res = await this._fetch(`${this.baseUrl}/task-files/${encodeURIComponent(taskId)}/sync`, {
      method: 'POST',
      headers: this._headers(agentId),
      body: JSON.stringify({ files }),
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(
        `task-files sync failed (${res.status})${errBody ? `: ${errBody.slice(0, 200)}` : ''}`
      );
    }
    return (await res.json()) as { dir: string; missing: string[] };
  }

  async writeTaskFile(
    agentId: string,
    taskId: string,
    name: string,
    data: Buffer
  ): Promise<string> {
    const res = await this._fetch(
      `${this.baseUrl}/task-files/${encodeURIComponent(taskId)}/${encodeURIComponent(name)}`,
      {
        method: 'PUT',
        headers: { ...this._headers(agentId), 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(data),
        signal: AbortSignal.timeout(120_000),
      }
    );
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(
        `task-files write failed (${res.status})${errBody ? `: ${errBody.slice(0, 200)}` : ''}`
      );
    }
    const out = (await res.json()) as { path: string };
    return out.path;
  }

  // ── Command execution ─────────────────────────────────────────────────

  async exec(
    agentId: string,
    command: string,
    options: { cwd?: string; timeout?: number; maxOutput?: number } = {}
  ): Promise<{ stdout: string; stderr: string }> {
    // Default 120s (historical behaviour of internal callers); run_command's
    // timeout_s can raise it up to the runner's 30 min ceiling.
    const timeout = Math.min(
      Math.max(1, Math.ceil((options.timeout || 120_000) / 1000)),
      EXEC_MAX_TIMEOUT_S
    );
    const { stdout, stderr } = await this._execShell(
      agentId,
      command,
      timeout,
      options.maxOutput,
      options.cwd
    );
    return { stdout, stderr };
  }

  async startBackground(
    agentId: string,
    command: string,
    options: { cwd?: string } = {}
  ): Promise<BackgroundCommandStatus> {
    const body: Record<string, unknown> = { command };
    if (options.cwd) body.cwd = options.cwd;
    const data = await this._bgCall(agentId, 'POST', '/exec-bg/start', body);
    if (data.status !== 'success') throw new Error(String(data.error || 'Background start failed'));
    return data as unknown as BackgroundCommandStatus;
  }

  async readBackgroundOutput(
    agentId: string,
    commandId: string,
    since = 0,
    maxBytes?: number
  ): Promise<BackgroundCommandOutput> {
    const qs = new URLSearchParams({ since: String(Math.max(0, Math.floor(since))) });
    if (maxBytes && maxBytes > 0) qs.set('max_bytes', String(Math.floor(maxBytes)));
    const path = `/exec-bg/${encodeURIComponent(commandId)}/output?${qs.toString()}`;
    return (await this._bgCall(agentId, 'GET', path)) as unknown as BackgroundCommandOutput;
  }

  async killBackground(agentId: string, commandId: string): Promise<BackgroundCommandStatus> {
    const path = `/exec-bg/${encodeURIComponent(commandId)}/kill`;
    return (await this._bgCall(agentId, 'POST', path)) as unknown as BackgroundCommandStatus;
  }

  async killAllBackground(agentId: string): Promise<number> {
    const data = await this._bgCall(agentId, 'POST', '/exec-bg/kill-all');
    return typeof data.killed === 'number' ? data.killed : 0;
  }

  /** JSON call to a runner /exec-bg endpoint; a non-2xx becomes an Error with the runner's detail. */
  async _bgCall(
    agentId: string,
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const res = await this._fetch(`${this.baseUrl}${path}`, {
      method,
      headers: this._headers(agentId),
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let detail = text;
      try {
        const parsed: unknown = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && 'detail' in parsed) {
          detail = String((parsed as { detail: unknown }).detail);
        }
      } catch {}
      if (res.status === 404 && !detail) detail = 'endpoint not found (runner too old?)';
      throw new Error(`${detail.slice(0, 300) || `runner error ${res.status}`}`);
    }
    return (await res.json()) as Record<string, unknown>;
  }

  // ── Private HTTP helpers ──────────────────────────────────────────────

  _headers(agentId: string | null, ownerId: string | null = null): Record<string, string> {
    const resolvedOwner = ownerId || (agentId ? this.ownerIds.get(agentId) : null) || null;
    const h: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Api-Key': this.apiKey,
      Authorization: `Bearer ${this.apiKey}`,
    };
    if (agentId) h['X-Agent-Id'] = agentId;
    if (resolvedOwner) h['X-Owner-Id'] = resolvedOwner;
    const perms = agentId ? this.permissions.get(agentId) : null;
    if (perms) h['X-Agent-Permissions'] = JSON.stringify(perms);
    if (agentId && this.llmConfigs.has(agentId)) {
      h['X-LLM-Config'] = JSON.stringify(this.llmConfigs.get(agentId));
    }
    return h;
  }

  /**
   * fetch() that names the runner service when the call never reaches it.
   *
   * A transport failure (DNS, refused connection, reset socket, timeout) says
   * nothing on its own: undici's message is the bare "fetch failed", and the
   * board showed it verbatim as `[System Error] Workflow action "decide"
   * failed ...: fetch failed` — no service, no endpoint, no reason. Rethrow
   * with all three, keeping the original on `cause`.
   *
   * HTTP-level failures are deliberately untouched: a non-2xx response is
   * returned as-is, and each caller formats its own (status, body) message.
   */
  async _fetch(url: string, init: RequestInit): Promise<Response> {
    try {
      return await fetch(url, init);
    } catch (err) {
      const endpoint = url.startsWith(this.baseUrl) ? url.slice(this.baseUrl.length) : url;
      const method = (init.method || 'GET').toUpperCase();
      throw new Error(
        `runner-service ${this.baseUrl} unreachable (${method} ${endpoint}): ${errorMessage(err)}`,
        { cause: err }
      );
    }
  }

  /** True when this runner advertises the native file API in /health. */
  async _fsAvailable(): Promise<boolean> {
    if (process.env.RUNNER_NATIVE_FS === '0') return false;
    if (this._fsSupport && Date.now() < this._fsSupport.expiresAt) return this._fsSupport.value;
    if (!this._fsProbe) {
      this._fsProbe = (async () => {
        try {
          const res = await fetch(`${this.baseUrl}/health`, { signal: AbortSignal.timeout(5000) });
          const body: unknown = res.ok ? await res.json().catch(() => null) : null;
          const caps =
            body && typeof body === 'object' && 'capabilities' in body
              ? (body as { capabilities?: unknown }).capabilities
              : null;
          const value = Array.isArray(caps) && caps.includes(FS_CAPABILITY);
          const readLines = value && caps.includes(FS_READ_LINES_CAPABILITY);
          this._fsSupport = { value, readLines, expiresAt: Date.now() + FS_PROBE_TTL_MS };
          return value;
        } catch {
          this._fsSupport = { value: false, expiresAt: Date.now() + FS_PROBE_ERROR_TTL_MS };
          return false;
        } finally {
          this._fsProbe = null;
        }
      })();
    }
    return this._fsProbe;
  }

  /**
   * Call `POST /fs/<op>`. Returns the JSON body, throws `FsError` for a typed
   * runner error, or returns FS_FALLBACK when the shell path must serve the
   * call (runner without the API, or agent without a project workspace).
   */
  async _fs<T = unknown>(
    agentId: string,
    op: 'read' | 'read-many' | 'write' | 'edit' | 'list' | 'glob' | 'grep',
    body: Record<string, unknown>
  ): Promise<T | FsFallback> {
    if (!(await this._fsAvailable())) return FS_FALLBACK;
    const res = await this._fetch(`${this.baseUrl}/fs/${op}`, {
      method: 'POST',
      headers: this._headers(agentId),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(90_000),
    });
    const text = await res.text().catch(() => '');
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    const err = parsed && typeof parsed === 'object' ? (parsed as FsErrorBody).error : undefined;
    if (err && isFsErrorCode(err.code)) {
      if (err.code === 'NO_WORKSPACE') return FS_FALLBACK;
      const { code, message, ...details } = err;
      throw new FsError(err.code, typeof message === 'string' ? message : String(code), details);
    }
    if (!res.ok) {
      if (res.status === 404 || res.status === 405) {
        // Route missing: the runner was swapped for an older image.
        // A rolling downgrade can remove read-many while retaining fs/v1.
        this._fsSupport = { value: op === 'read-many', expiresAt: Date.now() + FS_PROBE_TTL_MS };
        return FS_FALLBACK;
      }
      throw new Error(`fs/${op} failed (${res.status})${text ? `: ${text.slice(0, 200)}` : ''}`);
    }
    return parsed as T;
  }

  /**
   * Execute a shell command on the runner-service via /exec-shell.
   */
  async _execShell(
    agentId: string,
    command: string,
    timeoutSecs: number = 60,
    maxOutput?: number,
    cwd?: string
  ): Promise<{ stdout: string; stderr: string }> {
    const body: Record<string, unknown> = { command, timeout: timeoutSecs };
    if (cwd) body.cwd = cwd;
    if (typeof maxOutput === 'number' && Number.isFinite(maxOutput) && maxOutput > 0) {
      body.max_output = Math.floor(maxOutput);
    }
    const res = await this._fetch(`${this.baseUrl}/exec-shell`, {
      method: 'POST',
      headers: this._headers(agentId),
      body: JSON.stringify(body),
      // Floor of 120s: a first /exec-shell after a runner restart also pays
      // for the agent HOME setup (recursive chown) before the command runs.
      signal: AbortSignal.timeout(Math.max((timeoutSecs + 60) * 1000, 120_000)),
    });
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw new Error(
        `exec-shell failed (${res.status})${errBody ? `: ${errBody.slice(0, 200)}` : ''}`
      );
    }
    const data: any = await res.json();
    if (data.status !== 'success') {
      const err: any = new Error(data.error || 'Command failed');
      err.stdout = data.output || '';
      err.stderr = data.output || '';
      throw err;
    }
    return { stdout: data.output || '', stderr: '' };
  }

  _sh(value: any): string {
    return `'${String(value).replace(/'/g, `'"'"'`)}'`;
  }
}
