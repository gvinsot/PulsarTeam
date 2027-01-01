import { errorMessage } from '../lib/errors.js';
import { truncateMiddle } from '../lib/truncateMiddle.js';
import {
  clampInt,
  GLOB_DEFAULT_LIMIT,
  SEARCH_DEFAULT_RESULTS,
  SEARCH_MAX_RESULTS,
  type ExecutionProvider,
  type TextReader,
  type SearchFilesOptions,
} from './execution/executionProvider.js';
import { FsError, closestMatchHint } from './execution/fsErrors.js';
import { isGitAuthFailure } from './execution/agentWorkspace.js';
import { formatReadFile, READ_FILE_MAX_LINES } from './readFileFormat.js';

// Tool definitions that will be injected into agent prompts
// Sanitize a tool argument: only strip a matching pair of surrounding quotes.
function sanitizeArg(arg: string): string {
  if (!arg) return arg;
  arg = arg.trim();
  if (arg.length >= 2) {
    const first = arg[0],
      last = arg[arg.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      arg = arg.slice(1, -1);
    }
  }
  return arg.trim();
}

// Normalize path: strip absolute prefixes and prevent traversal attacks
function normalizePath(pathArg: string): string {
  let p = sanitizeArg(pathArg);
  // Decode any URL-encoded characters that could bypass path checks
  try {
    p = decodeURIComponent(p);
  } catch {}
  // Strip /workspace/<project>/ or /projects/<project>/ prefixes
  p = p.replace(/^\/workspace\/[^/]+\//, '');
  p = p.replace(/^\/projects\/[^/]+\//, '');
  // Strip any remaining leading slashes
  if (p.startsWith('/')) p = p.replace(/^\/+/, '');
  // Remove ALL path traversal segments (.. in any form)
  p = p
    .split('/')
    .filter(seg => seg !== '..' && seg !== '.')
    .join('/');
  // Block null bytes (classic injection vector)
  p = p.replace(/\0/g, '');
  // Validate the result stays within project — no absolute paths after normalization
  if (p.startsWith('/') || p.includes('/../') || p.endsWith('/..')) {
    console.warn(`🛡️ [Security] Path traversal blocked: ${pathArg}`);
    return '__blocked_path__';
  }
  return p || '.';
}

/**
 * Accident guardrail for the `run_command` tool — NOT a security boundary.
 *
 * These patterns match the literal command string before any shell has expanded
 * it, so they are bypassable by anyone who tries (`/bin/sh -c 'shutdow'"n"`,
 * `eval "$(printf …)"`, a wrapper script, a Makefile target). They also only
 * cover this tool: an agent CLI driven through the interactive PTY spawns its
 * own processes and never reaches this function. The point is to stop a
 * well-behaved model from *accidentally* rebooting the host or reformatting a
 * disk mid-task — nothing more should be gated on it, and "the list missed X"
 * is not a vulnerability.
 *
 * Real containment lives in the runner: a per-agent UID with a 0700 HOME
 * (`runner-service/src/agent_user.py`), `cap_drop: ALL` +
 * `no-new-privileges:true` in `docker-compose.yml`, environment sanitisation in
 * `runner-service/src/command_security.py`, and the per-agent
 * `execution.shellAccess` permission. See SECURITY.md.
 */
const BLOCKED_COMMAND_PATTERNS = [
  // Recognise command positions, so paths and arguments such as runner-service,
  // `grep halt src` and `git log --format=%nft` do not trigger the guardrail.
  // This is deliberately a literal heuristic, not a shell parser (see above).
  ...[
    /shutdown\b/,
    /reboot\b/,
    /poweroff\b/,
    /halt\b/,
    /mkfs\b/,
    /fdisk\b/,
    /iptables\b/,
    /nft\b/,
    /ufw\b/,
    /useradd\b/,
    /userdel\b/,
    /usermod\b/,
    /passwd\b/,
    /crontab\b/,
    /systemctl\b/,
    /service\b/,
    /nc\b\s+-l/,
    /ncat\b\s+-l/,
    /socat\b/,
    /nmap\b/,
    /masscan\b/,
    /tcpdump\b/,
    /tshark\b/,
    /mkfifo\b/,
    /mknod\b/,
  ].map(pattern => new RegExp(String.raw`(?:^|[;&|(]\s*|\bsudo\s+|\bxargs\s+)${pattern.source}`)),
  // Paths/devices and the reverse-shell signature still match anywhere.
  /\/proc\/self\/environ/,
  /\/proc\/\d+\/environ/,
  /\/dev\/tcp\//,
  /\/dev\/udp\//,
  /\bbash\s+-i\s+>&/,
];

/**
 * Screen a command against the guardrail above. `null` means "no known footgun
 * in the literal string", not "safe to run".
 */
function validateCommand(command: string): string | null {
  if (!command?.trim()) return 'Empty command';
  for (const pattern of BLOCKED_COMMAND_PATTERNS) {
    if (pattern.test(command)) {
      console.warn(`🛡️ [Guardrail] Refused command from agent: ${command.slice(0, 100)}`);
      return 'Command refused by the safety guardrail';
    }
  }
  return null;
}

/**
 * Per-tool extras attached to a tool result. `path` / `query` / `command` are
 * declared because consumers read them back; everything else a tool chooses to
 * report (sizes, line ranges, truncation flags) rides on the index signature as
 * `unknown`, so reading one has to narrow it first.
 */
export interface ToolResultMeta {
  /** File or directory the tool touched. */
  path?: string;
  /** Search term — search_files. */
  query?: string;
  /** Shell command that ran — run_command. */
  command?: string;
  [key: string]: unknown;
}

/**
 * What every tool hands back.
 *
 * `result` and `error` are both optional rather than split into a discriminated
 * union on `success`: the failure branch frequently carries partial output in
 * `result` too (a command that failed still produced stdout), and this tsc does
 * not narrow the negative branch of such a union anyway.
 */
export interface ToolResult {
  success: boolean;
  /** Tool output — the command's stdout, the file's contents, ... */
  result?: string;
  /** Failure reason, set whenever `success` is false. */
  error?: string;
  meta?: ToolResultMeta;
}

/**
 * The error every tool returns when the workspace could not be prepared. It
 * names the cause, so the agent reports something the user can act on.
 */
function environmentUnavailableError(cause: string | null, project: string | null): string {
  const hint =
    cause && isGitAuthFailure(cause)
      ? ` GitHub access to "${project || 'the repository'}" failed: GitHub must be connected (or reconnected) for this agent or its board.`
      : '';
  return (
    `Execution environment is not available.${hint}${cause ? ` Cause: ${cause}.` : ''} ` +
    'Retrying will not help until this is fixed. Please report this error.'
  );
}

/**
 * Execute a tool command using the execution provider (sandbox or coder-service).
 * @param {string} toolName
 * @param {string[]} args
 * @param {string} projectPath - project name
 * @param {import('./execution/executionProvider.js').ExecutionProvider} provider
 * @param {string} agentId
 */
export async function executeTool(
  toolName: string,
  args: string[],
  projectPath: string | null,
  provider: ExecutionProvider,
  agentId: string,
  textReader?: TextReader
): Promise<ToolResult> {
  if (!provider || !agentId) {
    return { success: false, error: 'Execution provider not available' };
  }

  if (!provider.hasEnvironment(agentId)) {
    // Attempt lazy initialization instead of just returning an error
    try {
      await provider.ensureProject(agentId, projectPath || null);
    } catch (initErr) {
      console.error(
        `⚠️  [Tool] Provider lazy init failed for agent ${agentId.slice(0, 8)}: ${errorMessage(initErr)}`
      );
    }
    if (!provider.hasEnvironment(agentId)) {
      return {
        success: false,
        error: environmentUnavailableError(provider.getPreparationError(agentId), projectPath),
      };
    }
  }

  // Verify execution environment matches the expected project
  const envProject = provider.getProject(agentId);
  if (projectPath && envProject && envProject !== projectPath) {
    console.error(
      `🚫 [Tool] Project mismatch! Agent ${agentId.slice(0, 8)} expects "${projectPath}" but execution env has "${envProject}". Blocking tool to prevent wrong-project execution.`
    );
    return {
      success: false,
      error: `Project mismatch: expected "${projectPath}" but execution environment is on "${envProject}". The task cannot safely execute. Please report this error.`,
    };
  }

  const cleanArgs = args.map(a => sanitizeArg(a));

  console.log(
    `🔧 [Tool] ${toolName}(${cleanArgs.map(a => (a?.length > 100 ? a.slice(0, 100) + '...' : a)).join(', ')}) | agent=${agentId.slice(0, 8)} project=${projectPath}`
  );

  try {
    switch (toolName) {
      case 'read_file':
        return await toolReadFile(
          provider,
          agentId,
          normalizePath(cleanArgs[0]),
          cleanArgs[1],
          cleanArgs[2],
          textReader
        );

      case 'write_file':
        return await toolWriteFile(provider, agentId, normalizePath(cleanArgs[0]), cleanArgs[1]);

      case 'edit_file':
        // old/new strings are taken raw: sanitizeArg would trim indentation and
        // trailing newlines, and strip quotes from a literal like "x".
        return await toolEditFile(
          provider,
          agentId,
          normalizePath(cleanArgs[0]),
          args[1] ?? '',
          args[2] ?? '',
          isTrue(cleanArgs[3])
        );

      case 'list_dir':
        return await toolListDir(provider, agentId, normalizePath(cleanArgs[0] || '.'));

      case 'search_files':
        // args: pattern, query, regex, case_sensitive, context_lines, files_only, max_results
        return await toolSearchFiles(provider, agentId, cleanArgs[0], cleanArgs[1], {
          regex: cleanArgs[2] ? !isFalse(cleanArgs[2]) : undefined,
          caseSensitive: isTrue(cleanArgs[3]),
          contextLines: toInt(cleanArgs[4]),
          filesOnly: isTrue(cleanArgs[5]),
          maxResults: toInt(cleanArgs[6]),
        });

      case 'glob':
        // args: pattern, path
        return await toolGlob(provider, agentId, cleanArgs[0], cleanArgs[1]);

      case 'run_command':
        return await toolRunCommand(provider, agentId, cleanArgs[0], {
          timeoutS: cleanArgs[1],
          background: cleanArgs[2],
          cwd: cleanArgs[3],
        });

      case 'read_output':
        return await toolReadOutput(provider, agentId, cleanArgs[0], cleanArgs[1]);

      case 'kill':
        return await toolKill(provider, agentId, cleanArgs[0]);

      case 'append_file':
        return await toolAppendFile(provider, agentId, normalizePath(cleanArgs[0]), cleanArgs[1]);

      default:
        return { success: false, error: `Unknown tool: ${toolName}` };
    }
  } catch (err) {
    return { success: false, error: errorMessage(err) };
  }
}

// ─── Tool implementations (all via execution provider) ──────────────────

const IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.svg',
  '.bmp',
  '.ico',
]);

function getFileExtension(path: string): string {
  const dot = path.lastIndexOf('.');
  return dot >= 0 ? path.slice(dot).toLowerCase() : '';
}

async function toolReadFile(
  provider: ExecutionProvider,
  agentId: string,
  filePath: string,
  startLineArg: string,
  endLineArg: string,
  textReader?: TextReader
) {
  if (filePath === '__blocked_path__') {
    return { success: false, error: 'Path blocked: detected path traversal attempt' };
  }
  try {
    const ext = getFileExtension(filePath);
    if (IMAGE_EXTENSIONS.has(ext) && ext !== '.svg') {
      const mimeMap: Record<string, string> = {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.webp': 'image/webp',
        '.bmp': 'image/bmp',
        '.ico': 'image/x-icon',
      };
      const mediaType = mimeMap[ext] || 'image/png';
      try {
        // Runner /fs/read (base64) when available; quoted `base64 -w0` otherwise.
        const b64 = (await provider.readFileBase64(agentId, filePath)).trim();
        if (b64 && b64.length < 10 * 1024 * 1024) {
          return {
            success: true,
            result: `[Image file: ${filePath} (${mediaType}, ${Math.round((b64.length * 3) / 4 / 1024)}KB)]`,
            images: [{ data: b64, mediaType }],
            meta: { path: filePath, isImage: true },
          };
        }
      } catch {}
      return {
        success: true,
        result: `[Binary image file: ${filePath} — too large to display or base64 failed]`,
        meta: { path: filePath, isImage: true },
      };
    }

    const start = parseInt(startLineArg, 10);
    const end = parseInt(endLineArg, 10);
    const read = textReader ?? provider.createTextReader?.(agentId);
    const file = read
      ? await read({
          path: filePath,
          start_line: start > 0 ? start : 1,
          end_line: start > 0 ? (end >= start ? end : undefined) : READ_FILE_MAX_LINES,
        })
      : { content: await provider.readFile(agentId, filePath) };
    // Numbered `cat -n` style for the model; see readFileFormat.ts.
    const formatted = formatReadFile(
      file.content,
      startLineArg,
      endLineArg,
      READ_FILE_MAX_LINES,
      file.total_lines
    );
    if (start > 0) {
      return {
        success: true,
        result: formatted.text,
        meta: {
          path: filePath,
          startLine: formatted.startLine,
          endLine: formatted.endLine,
          totalLines: formatted.totalLines,
        },
      };
    }
    return {
      success: true,
      result: formatted.text,
      meta: {
        path: filePath,
        size: file.utf16_length ?? file.content.length,
        lines: formatted.totalLines,
        ...(formatted.truncated ? { truncated: true } : {}),
      },
    };
  } catch (err) {
    if (errorMessage(err).includes('No such file')) {
      return { success: false, error: `File not found: ${filePath}` };
    }
    throw err;
  }
}

async function toolWriteFile(
  provider: ExecutionProvider,
  agentId: string,
  filePath: string,
  content: string
) {
  if (filePath === '__blocked_path__') {
    return { success: false, error: 'Path blocked: detected path traversal attempt' };
  }
  await provider.writeFile(agentId, filePath, content);
  return {
    success: true,
    result: `File written: ${filePath} (${content.length} bytes)`,
    meta: { path: filePath, size: content.length },
  };
}

function isTrue(value: string | undefined): boolean {
  return /^(true|1|yes)$/i.test((value || '').trim());
}

function isFalse(value: string | undefined): boolean {
  return /^(false|0|no)$/i.test((value || '').trim());
}

/** Optional integer argument; undefined when absent or not a number. */
function toInt(value: string | undefined): number | undefined {
  if (!value || !value.trim()) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : undefined;
}

/**
 * edit_file (ADR sandbox-agentic-loop lot 2 §5): exact string replacement
 * through ExecutionProvider.editFile (runner /fs/edit, or readFile + writeFile).
 * Errors are typed FsErrors; NO_MATCH gets the closest file lines appended so
 * the model can fix its old_string without a full re-read.
 */
async function toolEditFile(
  provider: ExecutionProvider,
  agentId: string,
  filePath: string,
  oldString: string,
  newString: string,
  replaceAll: boolean
): Promise<ToolResult> {
  if (filePath === '__blocked_path__') {
    return { success: false, error: 'Path blocked: detected path traversal attempt' };
  }
  if (!filePath || filePath === '.') {
    return { success: false, error: 'INVALID_ARGUMENT: path is required' };
  }
  try {
    const res = await provider.editFile(agentId, filePath, oldString, newString, replaceAll);
    const summary = `File edited: ${res.path} (${res.replacements} replacement${res.replacements === 1 ? '' : 's'})`;
    return {
      success: true,
      result: res.diff ? `${summary}\n${res.diff}` : summary,
      meta: { path: res.path, replacements: res.replacements },
    };
  } catch (err) {
    if (err instanceof FsError) {
      let error = err.message;
      if (err.code === 'NO_MATCH') {
        const hint = await provider
          .readFile(agentId, filePath)
          .then(content => closestMatchHint(content, oldString))
          .catch(() => '');
        error += hint
          ? `\n${hint}`
          : '\nRead the file again and copy old_string exactly as it appears.';
      }
      return { success: false, error, meta: { path: filePath, code: err.code } };
    }
    if (/No such file/i.test(errorMessage(err))) {
      return { success: false, error: `NOT_FOUND: file not found: ${filePath}` };
    }
    throw err;
  }
}

async function toolListDir(provider: ExecutionProvider, agentId: string, dirPath: string) {
  const output = await provider.listDir(agentId, dirPath);
  return {
    success: true,
    result: output || '(empty directory)',
    meta: { path: dirPath },
  };
}

/**
 * search_files v2 (ADR sandbox-agentic-loop lot 3 §7): ripgrep first (grep
 * fallback), .gitignore honoured, node_modules skipped. An empty `pattern`
 * searches every file. A truncated result says so, so the model narrows the
 * search instead of assuming it saw everything.
 */
async function toolSearchFiles(
  provider: ExecutionProvider,
  agentId: string,
  pattern: string,
  query: string,
  opts: SearchFilesOptions
): Promise<ToolResult> {
  if (!query) return { success: false, error: 'search_files: query is required' };
  const maxResults = clampInt(opts.maxResults, SEARCH_DEFAULT_RESULTS, 1, SEARCH_MAX_RESULTS);
  const { text, truncated } = await provider.searchFiles(agentId, pattern || '*', query, {
    ...opts,
    maxResults,
  });
  const unit = opts.filesOnly ? 'files' : 'matches';
  const note = truncated
    ? `\n[truncated: showing the first ${maxResults} ${unit}. Narrow the query or pattern, or raise max_results (max ${SEARCH_MAX_RESULTS}).]`
    : '';
  return {
    success: true,
    result: (text || 'No matches found') + note,
    meta: { query, pattern: pattern || '*', truncated },
  };
}

/** glob (ADR lot 3 §7): files by name, most recently modified first. */
async function toolGlob(
  provider: ExecutionProvider,
  agentId: string,
  pattern: string,
  dirPath: string
): Promise<ToolResult> {
  if (!pattern) return { success: false, error: 'glob: pattern is required' };
  const path =
    (dirPath ? normalizePath(dirPath) : '').replace(/^(\.\/)+/, '').replace(/\/+$/, '') || '.';
  const { matches, truncated } = await provider.glob(agentId, pattern, {
    path,
    sort: 'mtime',
    limit: GLOB_DEFAULT_LIMIT,
  });
  const note = truncated
    ? `\n[truncated: showing the ${GLOB_DEFAULT_LIMIT} most recently modified files. Use a narrower pattern or path.]`
    : '';
  return {
    success: true,
    result: (matches.length ? matches.join('\n') : 'No files found') + note,
    meta: { path, pattern, count: matches.length, truncated },
  };
}

// ─── RTK (Rust Token Killer) — automatic command rewriting ──────────────────
// RTK wraps common CLI commands to produce compressed output that saves 60-90%
// tokens when sent back to the LLM.  Only safe, read-only commands are rewritten.

const RTK_REWRITE_RULES: { pattern: RegExp; rewrite: (cmd: string) => string }[] = [
  // git commands (read-only)
  { pattern: /^git\s+status\b/, rewrite: cmd => cmd.replace(/^git\s+status/, 'rtk git status') },
  { pattern: /^git\s+diff\b/, rewrite: cmd => cmd.replace(/^git\s+diff/, 'rtk git diff') },
  { pattern: /^git\s+log\b/, rewrite: cmd => cmd.replace(/^git\s+log/, 'rtk git log') },
  // file listing
  { pattern: /^ls\b/, rewrite: cmd => cmd.replace(/^ls/, 'rtk ls') },
  { pattern: /^tree\b/, rewrite: cmd => cmd.replace(/^tree/, 'rtk ls') },
  // search
  { pattern: /^grep\s/, rewrite: cmd => cmd.replace(/^grep/, 'rtk grep') },
  { pattern: /^rg\s/, rewrite: cmd => cmd.replace(/^rg/, 'rtk grep') },
  // find
  { pattern: /^find\s/, rewrite: cmd => cmd.replace(/^find/, 'rtk find') },
  // test runners — failures-only output
  {
    pattern: /^(npm\s+test|npx\s+jest|npx\s+vitest|npx\s+mocha|pytest|cargo\s+test|go\s+test)\b/,
    rewrite: cmd => `rtk test ${cmd}`,
  },
  // build commands
  { pattern: /^(npm\s+run\s+build|cargo\s+build|go\s+build|make)\b/, rewrite: cmd => `rtk ${cmd}` },
  // linting
  { pattern: /^(npx\s+eslint|eslint|golangci-lint)\b/, rewrite: cmd => `rtk lint ${cmd}` },
];

// Commands that should NEVER be rewritten (write operations, interactive, piped)
const RTK_SKIP_PATTERNS = [
  /\|/, // piped commands — RTK can't wrap pipelines
  /&&/, // chained commands
  /;/, // sequential commands
  /^git\s+(add|commit|push|pull|merge|rebase|checkout|reset|stash|clone)\b/,
  /^(npm\s+install|npm\s+ci|yarn|pnpm|pip|apt|apk)\b/,
  /^(docker|kubectl|curl|wget)\b/,
  /^(cat|head|tail|echo|printf|mkdir|rm|cp|mv|touch|chmod|chown)\b/,
  /^rtk\b/, // already rewritten
];

/**
 * Attempt to rewrite a command with RTK prefix for token-optimized output.
 * Returns the original command if RTK is not applicable.
 */
function rtkRewrite(command: string): string {
  const trimmed = command.trim();
  // Skip if any exclusion pattern matches
  if (RTK_SKIP_PATTERNS.some(p => p.test(trimmed))) return trimmed;
  // Try rewrite rules in order
  for (const rule of RTK_REWRITE_RULES) {
    if (rule.pattern.test(trimmed)) {
      return rule.rewrite(trimmed);
    }
  }
  return trimmed;
}

/**
 * A failed `exec` rejects with an error that also carries the captured streams
 * and the exit status. Read them off the caught `unknown` without assuming the
 * shape: a rejection from anywhere else simply yields empty output.
 */
function execFailure(err: unknown): {
  stdout: string;
  stderr: string;
  code: string | number | undefined;
} {
  if (err !== null && typeof err === 'object') {
    const source = err as Record<string, unknown>;
    const code = source.code;
    return {
      stdout: typeof source.stdout === 'string' ? source.stdout : '',
      stderr: typeof source.stderr === 'string' ? source.stderr : '',
      code: typeof code === 'string' || typeof code === 'number' ? code : undefined,
    };
  }
  return { stdout: '', stderr: '', code: undefined };
}

/** Size budget for one run_command result, `exit_code=N` header included. */
const RUN_COMMAND_MAX_OUTPUT = 10000;

/**
 * Exit status of a failed exec. A local child process rejects with a numeric
 * `code`; the runner's /exec-shell only reports it as text ("Command failed
 * with exit code N" in the message, "[exit code: N]" in the output). Anything
 * unreadable (timeout, transport error) counts as 1.
 */
export function execExitCode(err: unknown, output = ''): number {
  const { code } = execFailure(err);
  if (typeof code === 'number' && Number.isInteger(code) && code !== 0) return code;
  const fromMessage = /exit code[:\s]+(\d+)/i.exec(`${errorMessage(err)}\n${output}`);
  const parsed = fromMessage ? Number(fromMessage[1]) : NaN;
  return Number.isInteger(parsed) && parsed !== 0 ? parsed : 1;
}

/**
 * Shape one run_command outcome. The output always starts with `exit_code=N`
 * so the model sees a failed build/test even when the result is otherwise
 * `success: true` (a non-zero command that printed output is still a usable
 * result); `meta.exitCode` / `meta.truncated` are also serialized to the model
 * by `toolResultContent`.
 */
export function runCommandResult(
  command: string,
  exitCode: number,
  rawOutput: string,
  extraMeta: Record<string, unknown> = {},
  error?: string
): ToolResult {
  const body = rawOutput.trim() ? rawOutput : '(no output)';
  // Keep head and tail: the failing assertion / error summary is usually last.
  const header = `exit_code=${exitCode}\n`;
  const kept = truncateMiddle(body, RUN_COMMAND_MAX_OUTPUT - header.length);
  const truncated = kept !== body;
  const result = header + kept;
  const meta = { command, exitCode, truncated, ...extraMeta };
  if (error !== undefined) {
    return { success: false, error: `exit_code=${exitCode}: ${error}`, result, meta };
  }
  return { success: true, result, meta };
}

const joinStreams = (stdout: string, stderr: string) => [stdout, stderr].filter(Boolean).join('\n');

/** A rejected exec: keep its output as a result, or report the error if it printed nothing. */
function runCommandFailure(command: string, err: unknown, extraMeta: Record<string, unknown>) {
  const failure = execFailure(err);
  // The runner copies the combined output into both streams; do not double it.
  const output =
    failure.stdout && failure.stdout === failure.stderr
      ? failure.stdout
      : joinStreams(failure.stdout, failure.stderr);
  const exitCode = execExitCode(err, output);
  return output.trim()
    ? runCommandResult(command, exitCode, output, extraMeta)
    : runCommandResult(command, exitCode, '', extraMeta, errorMessage(err));
}

/** run_command's `timeout_s`: default, and ceiling (the runner enforces the same 30 min). */
export const RUN_COMMAND_DEFAULT_TIMEOUT_S = 300;
export const RUN_COMMAND_MAX_TIMEOUT_S = 1800;

/** Bytes of background output returned per read_output call (keeps the result under budget). */
const READ_OUTPUT_CHUNK_BYTES = 8000;

export interface RunCommandOptions {
  /** Raw `timeout_s` argument (string from the positional args, may be empty). */
  timeoutS?: string;
  /** Raw `background` argument: "true"/"1" start it in the background. */
  background?: string;
  /** Raw `cwd` argument, relative to the project root. */
  cwd?: string;
}

/** `timeout_s` → seconds, or an error message. Above the ceiling is clamped, not refused. */
export function parseTimeoutS(raw: string | undefined): { seconds: number } | { error: string } {
  if (raw === undefined || raw.trim() === '') return { seconds: RUN_COMMAND_DEFAULT_TIMEOUT_S };
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    return { error: `Invalid timeout_s "${raw}": expected a positive number of seconds` };
  }
  return { seconds: Math.min(Math.ceil(n), RUN_COMMAND_MAX_TIMEOUT_S) };
}

/**
 * run_command's `cwd` → a clean project-relative path ('' = project root), or an
 * error. Refused rather than silently rewritten (unlike normalizePath): running
 * `rm -rf build` somewhere other than where the model asked is worse than an
 * error. The runner re-checks after resolving symlinks (resolve_exec_cwd).
 */
export function parseCommandCwd(raw: string | undefined): { cwd: string } | { error: string } {
  if (raw === undefined) return { cwd: '' };
  const p = raw.trim();
  if (!p || p === '.' || p === './') return { cwd: '' };
  if (p.includes('\0')) return { error: 'Invalid cwd: contains a NUL byte' };
  if (p.startsWith('/') || p.startsWith('~') || /^[a-zA-Z]:[\\/]/.test(p)) {
    return { error: `Invalid cwd "${p}": must be relative to the project root` };
  }
  const segments = p.split(/[\\/]+/).filter(seg => seg !== '' && seg !== '.');
  if (segments.some(seg => seg === '..')) {
    return { error: `Invalid cwd "${p}": ".." is not allowed (stay inside the project)` };
  }
  return { cwd: segments.join('/') };
}

const isTruthy = (raw: string | undefined) => /^(true|1|yes)$/i.test((raw || '').trim());

const TIMEOUT_RE = /timed out after (\d+)s/i;

/** A synchronous run that hit its timeout_s: clear error, exit code 124 like `timeout(1)`. */
function runCommandTimeout(
  command: string,
  err: unknown,
  timeoutS: number,
  extraMeta: Record<string, unknown>
): ToolResult {
  const partial = execFailure(err).stdout;
  return runCommandResult(
    command,
    124,
    partial,
    { ...extraMeta, timedOut: true, timeoutS },
    `Command timed out after ${timeoutS}s (timeout_s) and was killed. ` +
      `Re-run it with a larger timeout_s (max ${RUN_COMMAND_MAX_TIMEOUT_S}) or with background: true and poll read_output.`
  );
}

async function toolRunCommand(
  provider: ExecutionProvider,
  agentId: string,
  command: string,
  options: RunCommandOptions = {}
): Promise<ToolResult> {
  // Accident guardrail, not a boundary — the runner's UID/capability isolation is
  // what actually contains this command. See BLOCKED_COMMAND_PATTERNS above.
  const blockReason = validateCommand(command);
  if (blockReason) {
    return { success: false, error: `🛡️ ${blockReason}` };
  }
  const parsedCwd = parseCommandCwd(options.cwd);
  if ('error' in parsedCwd) return { success: false, error: `🛡️ ${parsedCwd.error}` };
  const cwd = parsedCwd.cwd || undefined;

  if (isTruthy(options.background)) {
    const started = await provider.startBackground(agentId, command, { cwd });
    return {
      success: true,
      result:
        `command_id=${started.command_id}\nstate=${started.state}\n` +
        'Started in the background. Poll it with read_output(command_id, since) and stop it with kill(command_id). ' +
        'It is killed automatically when the task ends.',
      meta: { command, background: true, commandId: started.command_id, cwd: cwd || '.' },
    };
  }

  const parsedTimeout = parseTimeoutS(options.timeoutS);
  if ('error' in parsedTimeout) return { success: false, error: parsedTimeout.error };
  const timeoutS = parsedTimeout.seconds;
  const execOptions = { timeout: timeoutS * 1000, ...(cwd ? { cwd } : {}) };
  const cwdMeta = cwd ? { cwd } : {};

  // Try RTK-rewritten command first, fall back to original on failure
  const rewritten = rtkRewrite(command);
  const useRtk = rewritten !== command.trim();
  const effectiveCommand = useRtk ? rewritten : command;

  if (useRtk) {
    console.log(`⚡ [RTK] Rewriting: "${command.slice(0, 80)}" → "${rewritten.slice(0, 80)}"`);
  }

  try {
    const { stdout, stderr } = await provider.exec(agentId, effectiveCommand, execOptions);
    return runCommandResult(command, 0, joinStreams(stdout, stderr), { rtk: useRtk, ...cwdMeta });
  } catch (err) {
    // A timeout is not retried: the fallback would just burn timeout_s again.
    if (TIMEOUT_RE.test(errorMessage(err))) {
      return runCommandTimeout(command, err, timeoutS, { rtk: useRtk, ...cwdMeta });
    }
    if (!useRtk) return runCommandFailure(command, err, { rtk: false, ...cwdMeta });
    // If RTK command failed, retry with original command
    console.log(
      `⚡ [RTK] Rewritten command failed, falling back to original: "${command.slice(0, 80)}"`
    );
    const fallbackMeta = { rtk: false, rtkFallback: true, ...cwdMeta };
    try {
      const { stdout, stderr } = await provider.exec(agentId, command, execOptions);
      return runCommandResult(command, 0, joinStreams(stdout, stderr), fallbackMeta);
    } catch (fallbackErr) {
      if (TIMEOUT_RE.test(errorMessage(fallbackErr))) {
        return runCommandTimeout(command, fallbackErr, timeoutS, fallbackMeta);
      }
      return runCommandFailure(command, fallbackErr, fallbackMeta);
    }
  }
}

async function toolReadOutput(
  provider: ExecutionProvider,
  agentId: string,
  commandId: string,
  sinceRaw: string | undefined
): Promise<ToolResult> {
  if (!commandId) return { success: false, error: 'command_id is required' };
  const since = sinceRaw ? Number(sinceRaw) : 0;
  if (!Number.isInteger(since) || since < 0) {
    return {
      success: false,
      error: `Invalid since "${sinceRaw}": expected next_offset from a previous read_output`,
    };
  }
  const out = await provider.readBackgroundOutput(
    agentId,
    commandId,
    since,
    READ_OUTPUT_CHUNK_BYTES
  );
  const header = [
    `command_id=${out.command_id}`,
    `state=${out.state}`,
    `exit_code=${out.exit_code ?? 'null'}`,
    `next_offset=${out.next_offset}`,
    ...(out.more ? ['more=true (call read_output again with since=next_offset)'] : []),
    ...(out.killed ? [`killed=${out.killed}`] : []),
    ...(out.detached_children
      ? ['detached_children=true (the shell exited, a child it started still runs)']
      : []),
    ...(out.dropped_bytes > 0
      ? [`dropped_bytes=${out.dropped_bytes} (older output no longer buffered)`]
      : []),
  ].join('\n');
  return {
    success: true,
    result: `${header}\n---\n${out.output || '(no new output)'}`,
    meta: {
      commandId: out.command_id,
      state: out.state,
      exitCode: out.exit_code,
      nextOffset: out.next_offset,
      more: out.more,
    },
  };
}

async function toolKill(
  provider: ExecutionProvider,
  agentId: string,
  commandId: string
): Promise<ToolResult> {
  if (!commandId) return { success: false, error: 'command_id is required' };
  const st = await provider.killBackground(agentId, commandId);
  return {
    success: true,
    result: `command_id=${st.command_id}\nstate=${st.state}\nexit_code=${st.exit_code ?? 'null'}${st.killed ? `\nkilled=${st.killed}` : ''}`,
    meta: { commandId: st.command_id, state: st.state, exitCode: st.exit_code },
  };
}

async function toolAppendFile(
  provider: ExecutionProvider,
  agentId: string,
  filePath: string,
  content: string
) {
  if (filePath === '__blocked_path__') {
    return { success: false, error: 'Path blocked: detected path traversal attempt' };
  }
  await provider.appendFile(agentId, filePath, content);
  return {
    success: true,
    result: `Content appended to: ${filePath}`,
    meta: { path: filePath },
  };
}
