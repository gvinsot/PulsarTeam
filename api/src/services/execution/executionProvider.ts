// ─── ExecutionProvider: Abstract base class for code execution backends ──────
//
// Both the Sandbox (Docker exec) and Coder Service (Claude Code HTTP) implement
// this interface so that the rest of the codebase interacts with a single,
// uniform API regardless of the underlying execution engine.

/**
 * Per-agent git authentication, resolved from a connected plugin
 * (GitHub OAuth on the agent / board / user). The runner-service installs
 * these credentials in the agent's HOME so subsequent `git` invocations from
 * the LLM agent (clone, fetch, push, gh CLI, ...) authenticate transparently.
 */
import { applyEdit, type EditFileResult } from './fsErrors.js';
import { unifiedDiff } from './unifiedDiff.js';

export interface TextRead {
  path: string;
  start_line: number;
  end_line?: number;
}

/** Missing total_lines means a legacy provider returned the whole file. */
export interface TextReadResult {
  content: string;
  total_lines?: number;
  utf16_length?: number;
}

export type TextReader = (request: TextRead) => Promise<TextReadResult>;

export interface GitCredentials {
  /** 'github' for now — gitlab/bitbucket can be wired in later. */
  provider: 'github';
  /** OAuth access token (or PAT). */
  token: string;
  /** GitHub login used as the username in the credential helper (optional). */
  username?: string | null;
}

/** State of a background command, as the runner reports it. */
export interface BackgroundCommandStatus {
  command_id: string;
  command: string;
  state: 'running' | 'exited';
  /** The shell exited but a process it left behind (`cmd &`) still runs. */
  detached_children: boolean;
  exit_code: number | null;
  /** Why it was killed ("user", "task_end", "max_lifetime"…), null otherwise. */
  killed: string | null;
  runtime_s: number;
}

export interface BackgroundCommandOutput extends BackgroundCommandStatus {
  output: string;
  since: number;
  /** Pass as `since` on the next read to get only new output. */
  next_offset: number;
  /** More buffered output is available right now past next_offset. */
  more: boolean;
  /** Bytes between `since` and the oldest retained byte (rolling buffer). */
  dropped_bytes: number;
}

/** An attachment as the runner identifies it: on-disk name + content hash. */
export interface TaskFileRef {
  name: string;
  sha256: string;
}

/** Maximum root listing exposed to chat via getFileTree. */
export const ROOT_TREE_LIMIT = 100;
/** Default and ceiling for search_files `max_results` (matches, or files with `files_only`). */
export const SEARCH_DEFAULT_RESULTS = 100;
export const SEARCH_MAX_RESULTS = 500;
/** Ceiling for search_files `context_lines`. */
export const SEARCH_MAX_CONTEXT = 10;
/** Default and ceiling for the number of files glob returns. */
export const GLOB_DEFAULT_LIMIT = 200;
export const GLOB_MAX_LIMIT = 1000;

export interface SearchFilesOptions {
  /** Treat `query` as a regex (default true); false = literal text. */
  regex?: boolean;
  /** Default false (case-insensitive). */
  caseSensitive?: boolean;
  /** Lines of context around each match (0–SEARCH_MAX_CONTEXT). */
  contextLines?: number;
  /** Only list the paths of matching files. */
  filesOnly?: boolean;
  /** Clamped to SEARCH_MAX_RESULTS. */
  maxResults?: number;
}

export interface SearchFilesResult {
  /** grep -n style lines (`./path:line:text`, context `./path-line-text`). */
  text: string;
  /** More matches existed than `maxResults`. */
  truncated: boolean;
}

export interface GlobOptions {
  /** Directory to search, relative to the project root. Default ".". */
  path?: string;
  /** "name" (default) or "mtime" (most recently modified first). */
  sort?: 'name' | 'mtime';
  /** Clamped to GLOB_MAX_LIMIT. */
  limit?: number;
}

export interface GlobResult {
  /** Project-relative paths. */
  matches: string[];
  truncated: boolean;
}

/** Clamp an optional integer option into [min, max], with a default. */
export function clampInt(value: number | undefined, def: number, min: number, max: number) {
  if (value === undefined || !Number.isFinite(value)) return def;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/**
 * @abstract
 * Base class that defines the contract every execution provider must fulfill.
 * Consumers (agentTools, agentManager) call these methods without knowing
 * whether the agent runs in a sandbox container or via the coder-service.
 */
export class ExecutionProvider {
  // ── Lifecycle ─────────────────────────────────────────────────────────

  /**
   * Associate (or clear) per-agent git credentials. Forwarded to the runner
   * by providers that support authenticated HTTPS git operations.
   * No-op by default.
   */
  setGitCredentials(_agentId: string, _creds: GitCredentials | null): void {
    // no-op
  }

  /**
   * Push the agent's git plugin credentials to the runner without requiring a
   * project clone — covers the case of CLI runners whose LLM may interact
   * with GitHub repos on its own initiative even when no `project` is pinned.
   * Default no-op; only providers backed by a remote runner override this.
   */
  async installGitCredentials(
    _agentId: string,
    _creds: GitCredentials | null = null
  ): Promise<void> {
    // no-op
  }

  /**
   * Make the agent's copy of a task's attachments match `files`: delete the
   * ones no longer attached and report which still need writeTaskFile (absent
   * or different content). null = this provider cannot hold task files.
   */
  async syncTaskFiles(
    _agentId: string,
    _taskId: string,
    _files: TaskFileRef[]
  ): Promise<{ dir: string; missing: string[] } | null> {
    return null;
  }

  /** Write one attachment for the agent; returns its absolute path. */
  async writeTaskFile(
    _agentId: string,
    _taskId: string,
    _name: string,
    _data: Buffer
  ): Promise<string> {
    throw new Error('This execution provider cannot hold task files');
  }

  /**
   * Associate (or clear) the resolved LLM configuration for an agent so the
   * runner can forward provider/model/API-key when invoking CLI backends
   * (opencode, claudecode, codex, ...). No-op by default.
   */
  setLlmConfig(_agentId: string, _llmConfig: any | null): void {
    // no-op
  }

  /**
   * Set (or clear with null) the agent's task-scoped secondary repos — extra
   * repos to clone alongside the primary `project`. Providers backed by a
   * remote runner forward this set on every ensure so the runner keeps them
   * instead of pruning. No-op by default.
   */
  setSecondaryRepos(
    _agentId: string,
    _repos: Array<{ provider?: string; fullName: string }> | null
  ): void {
    // no-op
  }

  /**
   * Why the agent's last environment preparation failed, null when it succeeded
   * or never ran. Tools quote it: without the cause, an agent can only report
   * that "something" is unavailable.
   */
  getPreparationError(_agentId: string): string | null {
    return null;
  }

  /**
   * Ensure the execution environment is ready for the given agent.
   * Idempotent — safe to call multiple times.
   *
   * @param agentId
   * @param project — project name
   * @param gitUrl  — git clone URL
   * @param gitCredentials — optional git auth (e.g. GitHub token from the
   *        connected plugin) to inject into the runner so the agent can
   *        clone / push via authenticated HTTPS.
   */
  async ensureProject(
    _agentId: string,
    _project: string | null = null,
    _gitUrl: string | null = null,
    _gitCredentials: GitCredentials | null = null
  ): Promise<void> {
    throw new Error('ensureProject() not implemented');
  }

  /**
   * Switch the agent to a different project, cleaning up the old one.
   */
  async switchProject(
    _agentId: string,
    _newProject: string,
    _gitUrl: string | null = null,
    _gitCredentials: GitCredentials | null = null
  ): Promise<void> {
    throw new Error('switchProject() not implemented');
  }

  /**
   * Tear down the execution environment for one agent.
   * @param agentId
   */
  async destroySandbox(_agentId: string): Promise<void> {
    throw new Error('destroySandbox() not implemented');
  }

  /** Tear down all agent environments managed by this provider. */
  async destroyAll(): Promise<void> {
    throw new Error('destroyAll() not implemented');
  }

  /**
   * Close the interactive terminal session for this agent, if the provider
   * supports one. The next terminal attach will spawn a fresh CLI process.
   */
  async closeTerminalSession(_agentId: string): Promise<boolean> {
    return false;
  }

  /**
   * Ask an interactive terminal-backed CLI to abort its active run while
   * keeping the shared terminal session alive.
   */
  async interruptTerminalSession(_agentId: string): Promise<boolean> {
    return false;
  }

  /**
   * Paste text into the interactive terminal prompt for runners that expose a
   * real CLI. This is intentionally narrow: workflow execute actions use it
   * to submit the task prompt to an idle CLI runner.
   */
  async sendTerminalInput(
    _agentId: string,
    _input: string,
    _options: { submit?: boolean } = {}
  ): Promise<boolean> {
    return false;
  }

  /**
   * Fetch the provider's interactive terminal session status (alive, pid,
   * latched `auth_error`, …) or null when no session / unsupported. Used by
   * the workflow engine to detect CLI auth failures on terminal-driven tasks.
   */
  async getTerminalSession(_agentId: string): Promise<any | null> {
    return null;
  }

  /** Bounded, plain-text terminal snapshot for task execution history. */
  async getTerminalOutput(_agentId: string): Promise<string | null> {
    return null;
  }

  // ── Query ─────────────────────────────────────────────────────────────

  /**
   * @param agentId
   * @returns true if the provider has an active environment for this agent
   */
  hasEnvironment(_agentId: string): boolean {
    throw new Error('hasEnvironment() not implemented');
  }

  /**
   * @param agentId
   * @returns currently active project name, or null
   */
  getProject(_agentId: string): string | null {
    throw new Error('getProject() not implemented');
  }

  /**
   * Get a compact file tree for the agent's project root.
   * @param agentId
   */
  getFileTree(_agentId: string): string | null {
    return null;
  }

  /**
   * Force refresh the cached file tree.
   * @param agentId
   */
  async refreshFileTree(_agentId: string): Promise<void> {
    // no-op by default
  }

  // ── File operations ───────────────────────────────────────────────────

  /**
   * Read a file's contents.
   * @param agentId
   * @param filePath — relative to project root
   * @returns file contents
   */
  async readFile(_agentId: string, _filePath: string): Promise<string> {
    throw new Error('readFile() not implemented');
  }

  /** One reader per read-only tool batch, scoped to a single agent. */
  createTextReader(agentId: string): TextReader {
    return async ({ path }) => ({ content: await this.readFile(agentId, path) });
  }

  /**
   * Write (create / overwrite) a file.
   * @param agentId
   * @param filePath
   * @param content
   */
  async writeFile(_agentId: string, _filePath: string, _content: string): Promise<any> {
    throw new Error('writeFile() not implemented');
  }

  /**
   * Append content to a file.
   * @param agentId
   * @param filePath
   * @param content
   */
  async appendFile(_agentId: string, _filePath: string, _content: string): Promise<any> {
    throw new Error('appendFile() not implemented');
  }

  /**
   * List directory contents.
   * @param agentId
   * @param dirPath — relative to project root
   */
  async listDir(_agentId: string, _dirPath: string): Promise<string> {
    throw new Error('listDir() not implemented');
  }

  /**
   * Search for text in files matching a glob pattern (search_files, ADR lot 3 §7).
   * ripgrep when available (.gitignore honoured), grep otherwise; .git and
   * node_modules are always skipped.
   * @param pattern — file-name glob (e.g. "*.js"); empty means every file
   * @param query   — regex (or literal with `regex: false`)
   */
  async searchFiles(
    _agentId: string,
    _pattern: string,
    _query: string,
    _opts?: SearchFilesOptions
  ): Promise<SearchFilesResult> {
    throw new Error('searchFiles() not implemented');
  }

  /**
   * Replace `oldString` with `newString` in a file (edit_file, ADR lot 2).
   * Typed errors (`FsError`): NOT_FOUND, BINARY, NO_MATCH, AMBIGUOUS_MATCH...
   * Default: read + replace + writeFile. Providers with a native atomic edit
   * (runner `/fs/edit`) override this.
   */
  async editFile(
    agentId: string,
    filePath: string,
    oldString: string,
    newString: string,
    replaceAll = false
  ): Promise<EditFileResult> {
    const before = await this.readFile(agentId, filePath);
    const { content, replacements } = applyEdit(before, oldString, newString, replaceAll, filePath);
    await this.writeFile(agentId, filePath, content);
    return { path: filePath, replacements, diff: unifiedDiff(filePath, before, content) };
  }

  /**
   * List files matching a glob (`**` supported), relative to the project root.
   * A pattern without '/' matches the file name at any depth.
   */
  async glob(_agentId: string, _pattern: string, _opts?: GlobOptions): Promise<GlobResult> {
    throw new Error('glob() not implemented');
  }

  /**
   * Read a (binary) file as base64, e.g. an image for a vision model.
   */
  async readFileBase64(agentId: string, filePath: string): Promise<string> {
    const result = await this.exec(agentId, `base64 -w0 '${filePath.replace(/'/g, `'"'"'`)}'`, {
      timeout: 30000,
    });
    return (result.stdout || '').trim();
  }

  // ── Command execution ─────────────────────────────────────────────────

  /**
   * Execute an arbitrary shell command in the agent's project context.
   * @param agentId
   * @param command
   * @param options
   */
  async exec(
    _agentId: string,
    _command: string,
    _options: { cwd?: string; timeout?: number; maxOutput?: number } = {}
  ): Promise<{ stdout: string; stderr: string }> {
    throw new Error('exec() not implemented');
  }

  // ── Background commands (run_command background:true) ─────────────────

  /** Start a command that outlives the call; resolves with its status. */
  async startBackground(
    _agentId: string,
    _command: string,
    _options: { cwd?: string } = {}
  ): Promise<BackgroundCommandStatus> {
    throw new Error('Background commands are not supported by this execution provider');
  }

  /** Output of a background command from byte offset `since`, plus its state. */
  async readBackgroundOutput(
    _agentId: string,
    _commandId: string,
    _since = 0,
    _maxBytes?: number
  ): Promise<BackgroundCommandOutput> {
    throw new Error('Background commands are not supported by this execution provider');
  }

  /** Stop a background command (its whole process group). */
  async killBackground(_agentId: string, _commandId: string): Promise<BackgroundCommandStatus> {
    throw new Error('Background commands are not supported by this execution provider');
  }

  /** Stop every background command of the agent (end of a task run). Returns the count. */
  async killAllBackground(_agentId: string): Promise<number> {
    return 0;
  }
}
