// Pre-check of a terminal update_task (agentManager/completionGuard.ts).
// ADR docs/adr-sandbox-agentic-loop-2026-11-06.md, Lot 4 §12. Acceptance: on a
// TestBoard task with a modified, uncommitted file, the first update_task to the
// final column is refused with a warning and the identical second call closes
// the task with the warning in its comment.
import { asAgent } from './helpers/fakeManager.js';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeTaskDbFake } from './helpers/taskDbFake.js';

const realDb = await import('../database.js');
const { rows, exports: taskDb } = makeTaskDbFake();
const BOARD = {
  id: 'board-test',
  name: 'TestBoard',
  workflow: {
    columns: [
      { id: 'todo', label: 'Todo' },
      { id: 'execute', label: 'Execute' },
      { id: 'done', label: 'Done' },
    ],
    transitions: [],
  },
};
mock.module('../database.js', {
  namedExports: {
    ...realDb,
    ...taskDb,
    getBoardById: async (id: string) => (id === BOARD.id ? BOARD : null),
    saveAgent: async () => true,
  },
});

const { HANDLERS } = await import('../agentManager/tools/handlers.js');
const { findLastTestRun, isTestOrBuildCommand, checkTerminalUpdate } =
  await import('../agentManager/completionGuard.js');

const AGENT_ID = 'guard-agent';

/** A real git repo; exec() runs the command in it, like the runner's /exec-shell. */
function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'guard-'));
  const sh = (cmd: string) => execSync(cmd, { cwd: dir, stdio: 'pipe' }).toString();
  sh('git init -q -b main && git config user.email t@t && git config user.name t');
  writeFileSync(join(dir, 'a.txt'), 'one\n');
  sh('git add . && git commit -qm init');
  const executionManager = {
    exec: async (_agentId: string, command: string) => {
      try {
        return { stdout: sh(command), stderr: '', exitCode: 0 };
      } catch (err: unknown) {
        const e = err as { status?: number; stderr?: Buffer };
        return { stdout: '', stderr: String(e.stderr || ''), exitCode: e.status ?? 1 };
      }
    },
  };
  return { dir, sh, executionManager, cleanup: () => rmSync(dir, { recursive: true }) };
}

function makeMgr(executionManager: unknown) {
  const moves: string[] = [];
  const completions: string[] = [];
  const mgr = {
    executionManager,
    _resolveTaskRef: async (id: string) => {
      const task = rows.get(id);
      return task ? { task, agentId: AGENT_ID } : null;
    },
    recordTaskCompletion: async (_a: string, { comment }: { comment: string }) => {
      completions.push(comment);
      return { success: true, result: 'ok', isTerminal: true };
    },
    setTaskStatus: async (_a: string, id: string, status: string) => {
      moves.push(status);
      rows.get(id).status = status;
      return rows.get(id);
    },
  };
  return { mgr, moves, completions };
}

function seedTask(id: string) {
  rows.set(id, {
    id,
    text: `Task ${id}`,
    status: 'execute',
    boardId: BOARD.id,
    agentId: AGENT_ID,
    assignee: AGENT_ID,
    history: [],
    comments: [],
    commits: [],
  });
}

function updateTask(mgr: unknown, agent: object, args: string[], inFlightTrace: unknown[] = []) {
  return HANDLERS.update_task({
    mgr,
    agent: asAgent(agent),
    agentId: AGENT_ID,
    call: { tool: 'update_task', args },
    streamCallback: null,
    dedup: {},
    depth: 0,
    inFlightTrace,
    batchResults: [],
  });
}

test.beforeEach(() => rows.clear());

test('TestBoard: uncommitted file → warning first, the identical second call forces closure', async () => {
  const repo = makeRepo();
  try {
    writeFileSync(join(repo.dir, 'a.txt'), 'two\n');
    seedTask('t1');
    const { mgr, moves, completions } = makeMgr(repo.executionManager);
    const agent = { name: 'Dev', project: 'org/repo', conversationHistory: [] };

    const first = await updateTask(mgr, agent, ['t1', 'done', 'Implemented it']);
    assert.equal(first.success, false);
    assert.equal(first.isTerminal, undefined, 'the warning does not end the loop');
    assert.match(first.error, /Uncommitted changes/);
    assert.match(first.error, /a\.txt/);
    assert.match(first.error, /repeat the same update_task call/);
    assert.deepEqual(moves, []);
    assert.deepEqual(completions, []);

    const second = await updateTask(mgr, agent, ['t1', 'done', 'Implemented it']);
    assert.equal(second.success, true);
    assert.equal(second.isTerminal, true);
    assert.deepEqual(moves, ['done']);
    assert.equal(completions.length, 1);
    assert.match(completions[0], /^Implemented it\n\n⚠️ Closed despite the completion check/);
    assert.match(completions[0], /a\.txt/);
  } finally {
    repo.cleanup();
  }
});

test('a status-only forced closure records the warning as a task comment', async () => {
  const repo = makeRepo();
  try {
    writeFileSync(join(repo.dir, 'b.txt'), 'new\n');
    seedTask('t2');
    const { mgr, moves } = makeMgr(repo.executionManager);
    const agent = { name: 'Dev', project: 'org/repo', conversationHistory: [] };
    assert.equal((await updateTask(mgr, agent, ['t2', 'done'])).success, false);
    assert.equal((await updateTask(mgr, agent, ['t2', 'done'])).success, true);
    assert.deepEqual(moves, ['done']);
    // The fake shares one row object, so the in-memory note and the persisted
    // append land in the same array: check the content, not the count.
    const comments: Array<{ text: string }> = rows.get('t2').comments;
    assert.ok(comments.length >= 1);
    assert.ok(comments.every(c => /Closed despite the completion check[\s\S]*b\.txt/.test(c.text)));
  } finally {
    repo.cleanup();
  }
});

test('a clean repo, a non-final move, or no project closes without a warning', async () => {
  const repo = makeRepo();
  try {
    seedTask('t3');
    const { mgr, moves } = makeMgr(repo.executionManager);
    const agent = { name: 'Dev', project: 'org/repo', conversationHistory: [] };
    assert.equal((await updateTask(mgr, agent, ['t3', 'done'])).success, true);

    writeFileSync(join(repo.dir, 'a.txt'), 'dirty\n');
    seedTask('t4');
    assert.equal((await updateTask(mgr, agent, ['t4', 'todo'])).success, true, 'not terminal');
    seedTask('t5');
    const noProject = { name: 'Dev', project: null, conversationHistory: [] };
    assert.equal((await updateTask(mgr, noProject, ['t5', 'done'])).success, true);
    assert.deepEqual(moves, ['done', 'todo', 'done']);
  } finally {
    repo.cleanup();
  }
});

test('a project that is not a git repo (or no exec channel) is never blocked', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'guard-norepo-'));
  try {
    const em = {
      exec: async (_a: string, command: string) => {
        try {
          return { stdout: execSync(command, { cwd: dir, stdio: 'pipe' }).toString(), exitCode: 0 };
        } catch {
          return { stdout: '', stderr: 'fatal: not a git repository', exitCode: 128 };
        }
      },
    };
    const task = { id: 'x', text: 'x' };
    const agent = { project: 'org/repo', conversationHistory: [] };
    for (const executionManager of [em, undefined]) {
      const d = await checkTerminalUpdate({
        mgr: { executionManager },
        agent,
        agentId: AGENT_ID,
        task,
        status: 'done',
      });
      assert.deepEqual(d, { action: 'proceed' });
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('a failed last test run warns; a later passing run clears it', async () => {
  const repo = makeRepo();
  try {
    seedTask('t6');
    const { mgr, moves } = makeMgr(repo.executionManager);
    const agent = { name: 'Dev', project: 'org/repo', conversationHistory: [] };
    const failing = [
      {
        id: 'c1',
        name: 'run_command',
        arguments: { command: 'npm test' },
        result: { success: false, meta: { command: 'npm test', exitCode: 1 } },
      },
    ];
    const warned = await updateTask(mgr, agent, ['t6', 'done', 'ok'], failing);
    assert.equal(warned.success, false);
    assert.match(warned.error, /last test\/build command failed: `npm test` → exit_code=1/);

    const passing = [
      ...failing,
      {
        id: 'c2',
        name: 'run_command',
        arguments: { command: 'npm test' },
        result: { success: true, meta: { command: 'npm test', exitCode: 0 } },
      },
    ];
    // Fixed: the re-run passes, so the next call closes cleanly (no warning note).
    const closed = await updateTask(mgr, agent, ['t6', 'done', 'ok'], passing);
    assert.equal(closed.success, true);
    assert.deepEqual(moves, ['done']);
  } finally {
    repo.cleanup();
  }
});

test('findLastTestRun reads history of the same task, batch args and background runs', () => {
  assert.equal(findLastTestRun([]), null);
  // Non-test commands do not count; quoted text is ignored.
  assert.equal(
    findLastTestRun([
      { name: 'run_command', arguments: { command: 'git commit -m "fix npm test"' } },
      { tool: 'run_command', args: ['ls -la'], success: false, meta: { exitCode: 2 } },
    ]),
    null
  );
  // Batch result shape (positional args).
  assert.deepEqual(
    findLastTestRun([
      { tool: 'run_command', args: ['pytest -q'], success: false, meta: { exitCode: 1 } },
    ]),
    { command: 'pytest -q', exitCode: 1, failed: true }
  );
  // Background: counts only once read_output reports it exited.
  const started = {
    name: 'run_command',
    result: {
      success: true,
      meta: { command: 'npm run build', background: true, commandId: 'bg1' },
    },
  };
  assert.equal(
    findLastTestRun([
      started,
      {
        name: 'read_output',
        result: { success: true, meta: { commandId: 'bg1', state: 'running' } },
      },
    ]),
    null
  );
  assert.deepEqual(
    findLastTestRun([
      started,
      {
        name: 'read_output',
        result: { success: true, meta: { commandId: 'bg1', state: 'exited', exitCode: 2 } },
      },
    ]),
    { command: 'npm run build', exitCode: 2, failed: true }
  );
  for (const cmd of [
    'scripts/check.sh api',
    'cd api && npx tsc --noEmit',
    'go test ./...',
    'make',
  ]) {
    assert.ok(isTestOrBuildCommand(cmd), cmd);
  }
  for (const cmd of ['cat test.txt', 'git status', 'echo "npm test"']) {
    assert.ok(!isTestOrBuildCommand(cmd), cmd);
  }
});
