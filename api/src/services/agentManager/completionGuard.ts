// ─── Pre-check of a terminal update_task (native loop only) ─────────────────
//
// ADR docs/adr-sandbox-agentic-loop-2026-11-06.md, Lot 4 §12 (P10). Sandbox
// agents closed tasks with uncommitted edits, unpushed commits, or right after
// a failing test run, because update_task to the final column was accepted
// blindly. Before a TERMINAL update_task of an agent with a project, the
// handler now checks:
//   - the working tree (`git status --porcelain`) and local commits that no
//     remote-tracking ref contains. Read through gitReconcile.readWorktreeState,
//     so the git querying/failure semantics live in one place.
//   - the last run_command that looks like a test or build, from the native
//     tool trace (exit_code from Lot 1, replayed history from Lot 2).
// A problem makes the FIRST call return a non-terminal tool result carrying a
// detailed warning. The SAME call again in the same task (same task, same
// target status) is accepted, and the warning is appended to the task comment.
//
// Never blocks: a task without a project, a project that is not a git repo, a
// failed git query (unknown), or no test command in the trace are all "clean".
// CLI runners never reach this: their update_task goes through the MCP
// (swarmApiMcp.applyTaskUpdate), not the native handler table.
import { readWorktreeState, type WorktreeState } from './tools/gitReconcile.js';

/** One native tool call with its result: a chat.ts nativeToolTrace entry, or an
 *  earlier result of the current batch (`args` positional instead of `arguments`). */
export interface TraceEntry {
  name?: string;
  tool?: string;
  arguments?: Record<string, unknown>;
  args?: unknown[];
  result?: TraceResult;
  success?: boolean;
  meta?: TraceMeta | null;
}

interface TraceMeta {
  command?: unknown;
  exitCode?: unknown;
  background?: unknown;
  commandId?: unknown;
  state?: unknown;
}

interface TraceResult {
  success?: boolean;
  meta?: TraceMeta | null;
}

export interface TestRun {
  command: string;
  exitCode: number | null;
  failed: boolean;
}

// Matched on the command with quoted strings removed, so a commit message such
// as `git commit -m "fix npm test"` is not taken for a test run.
const TEST_OR_BUILD_PATTERNS: RegExp[] = [
  /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|build|typecheck|lint|check|verify|ci)(?::\S*)?\b/,
  /\b(?:tsc|vitest|jest|mocha|eslint)\b/,
  /\bplaywright\s+test\b/,
  /\bpytest\b|\bpython3?\s+-m\s+(?:pytest|unittest)\b|\btox\b|\bmypy\b|\bruff\s+check\b/,
  /\bgo\s+(?:test|build|vet)\b/,
  /\bcargo\s+(?:test|build|check|clippy)\b/,
  /\b(?:mvnw?|gradlew?)\b/,
  /\bdotnet\s+(?:test|build)\b/,
  /(?:^|[\s;&|(])make\b/,
  /\b(?:check|test|build)\.sh\b/,
  /\bdocker\s+build\b/,
];

export function isTestOrBuildCommand(command: string): boolean {
  const bare = command.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "''");
  return TEST_OR_BUILD_PATTERNS.some(re => re.test(bare));
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);

function entryParts(entry: TraceEntry) {
  const name = entry.name || entry.tool || '';
  const meta = entry.result?.meta ?? entry.meta ?? null;
  const success = entry.result?.success ?? entry.success;
  const command =
    str(meta?.command) ??
    str(entry.arguments?.command) ??
    (Array.isArray(entry.args) ? str(entry.args[0]) : null);
  return { name, meta, success, command };
}

/** The last finished test/build command of the trace (oldest → newest order).
 *  A background run counts when read_output/kill reports it exited; while it
 *  is still running it is not a result yet. */
export function findLastTestRun(entries: TraceEntry[]): TestRun | null {
  const background = new Map<string, string>();
  let last: TestRun | null = null;
  for (const entry of entries) {
    const { name, meta, success, command } = entryParts(entry);
    const exit = typeof meta?.exitCode === 'number' ? meta.exitCode : null;
    if (name === 'run_command' && command) {
      if (meta?.background === true) {
        if (typeof meta.commandId === 'string') background.set(meta.commandId, command);
        continue;
      }
      if (!isTestOrBuildCommand(command)) continue;
      last = { command, exitCode: exit, failed: exit !== null ? exit !== 0 : success === false };
    } else if ((name === 'read_output' || name === 'kill') && meta?.state === 'exited') {
      const started = typeof meta.commandId === 'string' ? background.get(meta.commandId) : null;
      if (!started || !isTestOrBuildCommand(started)) continue;
      background.delete(meta.commandId as string);
      last = { command: started, exitCode: exit, failed: exit === null || exit !== 0 };
    }
  }
  return last;
}

/** Trace of the task so far: replayed history turns of this task, then the
 *  in-flight turn's trace, then earlier results of the current batch. */
export function taskTraceEntries(
  agent: { conversationHistory?: unknown },
  taskId: string,
  inFlight: unknown[] = [],
  batch: unknown[] = []
): TraceEntry[] {
  const history = Array.isArray(agent.conversationHistory) ? agent.conversationHistory : [];
  const past = history.flatMap((m: unknown) => {
    const msg = (m ?? {}) as { role?: unknown; taskId?: unknown; nativeToolTrace?: unknown };
    return msg.role === 'assistant' && msg.taskId === taskId && Array.isArray(msg.nativeToolTrace)
      ? (msg.nativeToolTrace as TraceEntry[])
      : [];
  });
  return [...past, ...(inFlight as TraceEntry[]), ...(batch as TraceEntry[])];
}

const MAX_LISTED = 20;

function listed(lines: string[]): string {
  const shown = lines.slice(0, MAX_LISTED).map(l => `    ${l}`);
  if (lines.length > MAX_LISTED) shown.push(`    … and ${lines.length - MAX_LISTED} more`);
  return shown.join('\n');
}

/** Problems found, one bullet each; empty when the task can close cleanly. */
export function describeProblems(tree: WorktreeState | null, test: TestRun | null): string[] {
  const problems: string[] = [];
  if (tree?.dirty.length) {
    problems.push(
      `Uncommitted changes in the project (${tree.dirty.length} path(s), git status --porcelain):\n${listed(tree.dirty)}`
    );
  }
  if (tree?.unpushed.length) {
    problems.push(
      `Local commit(s) not pushed (${tree.unpushed.length}):\n${listed(tree.unpushed)}`
    );
  }
  if (test?.failed) {
    problems.push(
      `The last test/build command failed: \`${test.command.slice(0, 200)}\` → exit_code=${test.exitCode ?? 'unknown'}`
    );
  }
  return problems;
}

interface PendingWarning {
  taskId: string;
  status: string;
}

// One pending warning per agent: the call it was issued for. In memory on
// purpose: losing it on a restart only means the model gets warned once more.
const pending = new WeakMap<object, PendingWarning>();

export type GuardDecision =
  { action: 'proceed' } | { action: 'warn'; warning: string } | { action: 'force'; note: string };

export interface GuardInput {
  mgr: { executionManager?: unknown };
  agent: { project?: string | null; conversationHistory?: unknown };
  agentId: string;
  task: { id: string; text?: string };
  /** Target column, '' when the call records a completion without a move. */
  status: string;
  inFlightTrace?: unknown[];
  batchResults?: unknown[];
}

/** Decide what a terminal update_task may do. Call it only for terminal calls. */
export async function checkTerminalUpdate(input: GuardInput): Promise<GuardDecision> {
  const { mgr, agent, agentId, task, status } = input;
  if (!agent.project) return { action: 'proceed' };

  let tree: WorktreeState | null = null;
  try {
    tree = await readWorktreeState(mgr.executionManager, agentId);
  } catch {
    tree = null;
  }
  const test = findLastTestRun(
    taskTraceEntries(agent, task.id, input.inFlightTrace, input.batchResults)
  );
  const problems = describeProblems(tree, test);
  const prior = pending.get(agent);
  if (!problems.length) {
    pending.delete(agent);
    return { action: 'proceed' };
  }
  const body = problems.map(p => `- ${p}`).join('\n');
  if (prior && prior.taskId === task.id && prior.status === status) {
    pending.delete(agent);
    return { action: 'force', note: `⚠️ Closed despite the completion check:\n${body}` };
  }
  pending.set(agent, { taskId: task.id, status });
  return {
    action: 'warn',
    warning:
      `Completion check: task "${String(task.text || task.id).slice(0, 60)}" was NOT updated.\n${body}\n\n` +
      'Fix this first: commit and push your changes, re-run the failing command until it passes, ' +
      'then call update_task again. If closing the task as it is really is intended, repeat the same ' +
      'update_task call: it will be accepted and this warning will be added to the task comment.',
  };
}
