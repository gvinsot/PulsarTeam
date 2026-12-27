import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { makeTaskDbFake } from './helpers/taskDbFake.js';
import { createsCycle, hasReached, normalizeDependencies } from '../../lib/taskDependencies.js';
import type { TaskDependency } from '../../lib/taskDependencies.js';
import { taskDependenciesSchema } from '../../schemas/tasks.js';
import type { WorkflowConfig } from '../workflow/taskStateMachine.js';

const workflow: WorkflowConfig = {
  userId: 'owner',
  columns: ['backlog', 'refine', 'execute', 'done'].map(id => ({ id, label: id })),
  transitions: ['refine', 'execute'].map(from => ({
    from,
    trigger: 'on_enter',
    actions: [{ type: 'change_status', target: 'done' }],
  })),
};
const { rows, exports: dbFake } = makeTaskDbFake();
let unreadable = false;
const realDb = await import('../database.js');
const realTasks = await import('../database/tasks.js');
mock.module('../database/tasks.js', {
  namedExports: { ...realTasks, getTaskByIdPrefix: async (id: string) => rows.get(id) || null },
});
mock.module('../database.js', {
  namedExports: {
    ...realDb,
    ...dbFake,
    tryAcquireTaskLock: async () => true,
    releaseTaskLock: async () => {},
    getBoardById: async (id: string) => ({ id, name: 'Board', user_id: 'owner', workflow }),
  },
});
mock.module('../database/taskDependencies.js', {
  namedExports: {
    getDependencyTargets: async (ids: string[]) => {
      if (unreadable) throw new Error('db down');
      return new Map(
        ids.flatMap(id => {
          const t = rows.get(id);
          return t && !t.deletedAt ? [[id, { id, boardId: t.boardId, status: t.status }]] : [];
        })
      );
    },
    getBoardDependencyEdges: async (boardId: string) =>
      new Map(
        [...rows.values()].filter(t => t.boardId === boardId).map(t => [t.id, t.dependencies || []])
      ),
  },
});
const realConfig = await import('../configManager.js');
mock.module('../configManager.js', {
  namedExports: {
    ...realConfig,
    getWorkflowForBoard: async () => workflow,
    getAllBoardWorkflows: async () => [{ boardId: 'board', workflow }],
  },
});
const { AgentManager } = await import('../agentManager.js');
const { processColumnEntry, recheckPendingTransitions } =
  await import('../workflow/workflowEngine.js');
const { validateDependencies } = await import('../workflow/dependencies.js');
const { applyColumnRenamesToBoardTasks } = await import('../workflow/renameBoardColumns.js');
const { setCurrentEnvironmentFromHost } = await import('../../lib/environment.js');
setCurrentEnvironmentFromHost('pulsar.example');

const dep = (
  taskId: string,
  requiredStatus = 'done',
  appliesTo: string | null = null
): TaskDependency => ({ taskId, requiredStatus, appliesTo });

function seed(id: string, status: string, dependencies: TaskDependency[] = [], boardId = 'board') {
  const task = {
    id,
    agentId: null,
    boardId,
    status,
    text: id,
    history: [],
    environment: 'prod',
    dependencies,
  };
  rows.set(id, task);
  return rows.get(id);
}
function manager() {
  rows.clear();
  unreadable = false;
  const io = { emit() {}, to: () => ({ emit() {} }) };
  return new AgentManager(io, null, null, null);
}
const settle = () => new Promise(resolve => setTimeout(resolve, 50));

test('a blocked task waits in its column, then runs once the dependency is done', async () => {
  const mgr = manager();
  const child = seed('child', 'backlog');
  const task = seed('task', 'execute', [dep('child')]);
  await processColumnEntry(task, mgr);
  assert.equal(task.status, 'execute');
  assert.equal(task._pendingOnEnter, 'execute');
  await recheckPendingTransitions(mgr);
  await settle();
  assert.equal(task.status, 'execute');

  child.status = 'done';
  await recheckPendingTransitions(mgr);
  await settle();
  assert.equal(task.status, 'done');
});

test('a dependency applying to another step does not block this one', async () => {
  const mgr = manager();
  seed('child', 'backlog');
  const task = seed('task', 'refine', [dep('child', 'done', 'execute')]);
  await processColumnEntry(task, mgr);
  assert.equal(task.status, 'done');
});

test('a deleted dependency frees the task, an unreadable one holds it', async () => {
  const mgr = manager();
  seed('child', 'backlog').deletedAt = new Date().toISOString();
  const task = seed('task', 'execute', [dep('child')]);
  unreadable = true;
  await processColumnEntry(task, mgr);
  assert.equal(task.status, 'execute');
  unreadable = false;
  await processColumnEntry(task, mgr);
  assert.equal(task.status, 'done');
});

test('later steps satisfy a dependency; error and unknown steps do not', () => {
  const columns = workflow.columns;
  assert.equal(hasReached('execute', 'refine', columns), true);
  assert.equal(hasReached('backlog', 'refine', columns), false);
  assert.equal(hasReached('error', 'refine', columns), false);
  assert.equal(hasReached('done', 'removed', columns), false);
});

test('validation refuses other boards, unknown steps, self and cycles', async () => {
  manager();
  seed('a', 'backlog');
  seed('b', 'backlog', [dep('a')]);
  seed('c', 'backlog', [dep('b')]);
  seed('foreign', 'backlog', [], 'other');
  const check = (id: string | null, deps: TaskDependency[]) =>
    validateDependencies(id, 'board', deps).then(r => r.ok);
  assert.equal(await check('c', [dep('a')]), true);
  assert.equal(await check(null, [dep('a', 'refine', 'execute')]), true);
  assert.equal(await check('a', [dep('a')]), false);
  assert.equal(await check('a', [dep('c')]), false);
  assert.equal(await check('a', [dep('foreign')]), false);
  assert.equal(await check('a', [dep('missing')]), false);
  assert.equal(await check('c', [dep('a', 'nope')]), false);
  assert.equal(await check('c', [dep('a', 'done', 'nope')]), false);
  assert.equal((await validateDependencies('a', null, [dep('b')])).ok, false);
  assert.equal(createsCycle('a', [dep('c')], new Map([['c', [dep('b')]]])), false);
});

test('renaming a column updates both steps of a dependency', async () => {
  const mgr = manager();
  mock.method(mgr, '_emit', () => {});
  seed('child', 'backlog');
  const task = seed('task', 'refine', [dep('child', 'execute', 'execute'), dep('x', 'done')]);
  await applyColumnRenamesToBoardTasks(mgr, 'board', [{ from: 'execute', to: 'build' }], 'user');
  assert.deepEqual(task.dependencies, [dep('child', 'build', 'build'), dep('x', 'done')]);
});

test('payloads and stored JSON are normalized', () => {
  const id = '7F1D0C5E-3C1B-4A0E-9C55-0D4B1E6A2B11';
  assert.deepEqual(taskDependenciesSchema.parse([{ taskId: id, requiredStatus: 'done' }]), [
    dep(id.toLowerCase()),
  ]);
  const twice = [
    { taskId: id, requiredStatus: 'done' },
    { taskId: id, requiredStatus: 'x' },
  ];
  assert.equal(taskDependenciesSchema.safeParse(twice).success, false);
  assert.deepEqual(normalizeDependencies([null, { taskId: 'a' }, dep('b')]), [dep('b')]);
  assert.deepEqual(normalizeDependencies(null), []);
});
