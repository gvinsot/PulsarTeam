/** Creating, modifying and removing task dependencies through the MCP tools. */
import test, { beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { makeTaskDbFake } from './helpers/taskDbFake.js';
import type { TaskDependency } from '../../lib/taskDependencies.js';
import type { AgentManager } from '../agentManager/index.js';

const BOARD = '11111111-1111-4111-8111-111111111111';
const FOREIGN_BOARD = '22222222-2222-4222-8222-222222222222';
const [A, B, C, FOREIGN, GONE] = ['a', 'b', 'c', 'd', 'e'].map(
  c => `${c.repeat(8)}-0000-4000-8000-000000000000`
);
const ALICE = { userId: 'alice', username: 'alice', role: 'advanced' as const, csrf: '' };
const workflow = {
  columns: [
    { id: 'backlog', label: 'Backlog' },
    { id: 'col_exec', label: 'In Progress' },
    { id: 'done', label: 'Done' },
  ],
  transitions: [],
};
const boards = [
  { id: BOARD, name: 'Alice', user_id: 'alice', workflow },
  { id: FOREIGN_BOARD, name: 'Bob', user_id: 'bob', workflow },
];

const { rows, exports: dbFake } = makeTaskDbFake();
const realDb = await import('../database.js');
const realTasks = await import('../database/tasks.js');
mock.module('../database/tasks.js', { namedExports: { ...realTasks, ...dbFake } });
mock.module('../database.js', {
  namedExports: {
    ...realDb,
    ...dbFake,
    getBoardById: async (id: string) => boards.find(b => b.id === id) || null,
    getBoardsByUser: async (id: string) => boards.filter(b => b.user_id === id),
    getBoardShare: async () => null,
  },
});
mock.module('../database/taskDependencies.js', {
  namedExports: {
    getDependencyTargets: async (ids: string[]) =>
      new Map(ids.filter(id => rows.has(id)).map(id => [id, rows.get(id)])),
    getBoardDependencyEdges: async (boardId: string) =>
      new Map(
        [...rows.values()].filter(t => t.boardId === boardId).map(t => [t.id, t.dependencies || []])
      ),
  },
});
const { createManagementMcpServer } = await import('../mcp/managementMcp.js');
const { createSwarmApiMcpServer } = await import('../swarmApiMcp.js');
const { createPulsarGatewayMcpServer } = await import('../pulsarGatewayMcp.js');

/** Dependencies seen by the workflow when the task enters its new column. */
let seenOnMove: TaskDependency[] | null = null;
let created: { dependencies?: TaskDependency[] }[] = [];
const manager = {
  agents: new Map([['agent', { id: 'agent', name: 'Dev', boardId: BOARD, ownerId: 'alice' }]]),
  _emit() {},
  _isActiveTaskStatus: () => true,
  _checkAutoRefine() {},
  async setTaskStatus(_agent: string, id: string, status: string) {
    seenOnMove = rows.get(id).dependencies;
    return Object.assign(rows.get(id), { status });
  },
  async addTask(_a: null, text: string, _s: unknown, status: string, opts: object) {
    created.push(opts);
    return { id: 'new', text, status, ...opts };
  },
} as unknown as AgentManager;

type Result = { isError?: boolean; content: { text: string }[] };
async function call(server: object, name: string, args: object) {
  const tools = (
    server as {
      _registeredTools: Record<
        string,
        {
          handler: (a: unknown) => Promise<Result>;
          inputSchema: { parse: (a: unknown) => unknown };
        }
      >;
    }
  )._registeredTools;
  const result = await tools[name].handler(tools[name].inputSchema.parse(args));
  return { failed: !!result.isError, body: JSON.parse(result.content[0].text) };
}
const management = () => createManagementMcpServer(manager, ALICE);
const gateway = () => createPulsarGatewayMcpServer(manager, {}, {}, 'agent', BOARD, false);
const dep = (taskId: string, requiredStatus: string, appliesTo: string | null = null) => ({
  taskId,
  requiredStatus,
  appliesTo,
});

beforeEach(() => {
  rows.clear();
  seenOnMove = null;
  created = [];
  for (const id of [A, B, C]) {
    rows.set(id, { id, boardId: BOARD, agentId: 'agent', status: 'backlog', dependencies: [] });
  }
  rows.set(FOREIGN, { id: FOREIGN, boardId: FOREIGN_BOARD, status: 'backlog', dependencies: [] });
});

for (const [name, server] of [
  ['management', management],
  ['gateway', gateway],
  ['swarm', () => createSwarmApiMcpServer(manager, 'agent')],
] as const) {
  test(`${name}: update_task adds, modifies and removes dependencies`, async () => {
    const update = (args: object) => call(server(), 'update_task', { task_id: A, ...args });

    const added = await update({
      set_dependencies: [
        { task_id: B, required_status: 'In Progress', applies_to: 'col_exec' },
        { task_id: C, required_status: 'done' },
      ],
    });
    assert.equal(added.failed, false, JSON.stringify(added.body));
    assert.deepEqual(added.body.task.dependencies, [
      dep(B, 'col_exec', 'col_exec'),
      dep(C, 'done'),
    ]);
    assert.equal(added.body.completed, false);

    await update({ set_dependencies: [{ task_id: B, required_status: 'Done' }] });
    assert.deepEqual(rows.get(A).dependencies, [dep(B, 'done'), dep(C, 'done')]);

    await update({ remove_dependencies: [B] });
    assert.deepEqual(rows.get(A).dependencies, [dep(C, 'done')]);
  });
}

test('invalid edits are refused and change nothing', async () => {
  rows.get(B).dependencies = [dep(A, 'done')];
  for (const args of [
    { set_dependencies: [{ task_id: A, required_status: 'done' }] },
    { set_dependencies: [{ task_id: B, required_status: 'done' }] }, // cycle
    { set_dependencies: [{ task_id: C, required_status: 'nowhere' }] },
    { set_dependencies: [{ task_id: FOREIGN, required_status: 'done' }] },
    { remove_dependencies: [C] },
  ]) {
    const result = await call(management(), 'update_task', {
      task_id: A,
      status: 'Done',
      ...args,
    });
    assert.equal(result.failed, true, JSON.stringify(args));
  }
  assert.deepEqual(rows.get(A).dependencies, []);
  assert.equal(rows.get(A).status, 'backlog');
});

test("an agent cannot edit the dependencies of another tenant's task", async () => {
  rows.get(FOREIGN).dependencies = [dep(GONE, 'done')];
  const result = await call(gateway(), 'update_task', {
    task_id: FOREIGN,
    remove_dependencies: [GONE],
  });
  assert.match(result.body.error, /not found/);
  assert.equal(rows.get(FOREIGN).dependencies.length, 1);
});

test('a dependency on a deleted task does not prevent editing the others', async () => {
  rows.get(A).dependencies = [dep(GONE, 'done')];
  const args = { task_id: A, set_dependencies: [{ task_id: B, required_status: 'done' }] };
  assert.equal((await call(management(), 'update_task', args)).failed, false);
  assert.deepEqual(rows.get(A).dependencies, [dep(GONE, 'done'), dep(B, 'done')]);
});

test('dependencies are saved before the status move they come with', async () => {
  await call(management(), 'update_task', {
    task_id: A,
    status: 'In Progress',
    set_dependencies: [{ task_id: B, required_status: 'done' }],
  });
  assert.deepEqual(seenOnMove, [dep(B, 'done')]);
});

test('an agent confined to an external task cannot change dependencies', async () => {
  Object.assign(rows.get(A), {
    trustLevel: 'approved',
    actionRunning: true,
    actionRunningAgentId: 'agent',
    dependencies: [dep(B, 'done')],
  });
  const result = await call(gateway(), 'update_task', { remove_dependencies: [B] });
  assert.match(result.body.error, /external task/);
  assert.equal(rows.get(A).dependencies.length, 1);
});

test('create_task accepts dependencies and validates them first', async () => {
  const create = (task_id: string) =>
    call(management(), 'create_task', {
      board_id: BOARD,
      task: 'New',
      dependencies: [{ task_id, required_status: 'In Progress' }],
    });
  assert.equal((await create(FOREIGN)).failed, true);
  assert.equal(created.length, 0);
  assert.deepEqual((await create(B)).body.task.dependencies, [dep(B, 'col_exec')]);
});
