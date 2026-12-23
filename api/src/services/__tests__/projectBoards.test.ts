import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { AgentManager } from '../agentManager/index.js';
import { setPool } from '../database/connection.js';
import { createRouteHarness, harnessUser } from './helpers/routeHarness.js';

const project = { id: randomUUID(), name: 'Studio', owner_id: 'owner' };
const request = { type: 'video_campaign', projectId: project.id };
const campaign = { id: randomUUID(), type: request.type, project_id: project.id };
const kanban = { id: randomUUID(), name: 'Tasks' };
const create = mock.fn(async (..._args: unknown[]) => kanban);
const db = await import('../database.js');
mock.module('../database.js', {
  namedExports: {
    ...db,
    getProjectsForUser: async (id: string) => (id === 'stranger' ? [] : [project]),
    getProjectById: async (id: string) => (id === project.id ? project : null),
    getBoardsByUser: async () => [kanban],
    createBoard: create,
    logBoardAudit: async () => {},
  },
});
const { boardRoutes } = await import('../../routes/boards.js');
const owner = createRouteHarness(boardRoutes({} as AgentManager), harnessUser({ userId: 'owner' }));
const reader = owner.as(harnessUser({ userId: 'reader' }));
const stranger = owner.as(harnessUser({ userId: 'stranger' }));

test.beforeEach(() => {
  create.mock.resetCalls();
  let exists = false;
  setPool({
    async query(sql: string, values: unknown[]) {
      if (sql.includes('INSERT INTO project_boards')) {
        assert.deepEqual(values, [project.id, request.type]);
        if (exists) return { rows: [] };
        exists = true;
      } else {
        assert.match(sql, /FROM project_boards WHERE project_id = ANY/);
        assert.deepEqual(values, [[project.id]]);
      }
      return { rows: exists ? [campaign] : [] };
    },
  } as unknown as Pool);
});
test.afterEach(() => setPool(null));

test('campaign creation needs a valid project and project administration', async () => {
  for (const body of [
    { type: 'unknown' },
    { type: request.type },
    { ...request, projectId: 'bad' },
    { ...request, workflow: {} },
  ]) {
    assert.equal((await owner.post('/', body)).status, 400);
  }
  assert.equal((await owner.post('/', { ...request, projectId: randomUUID() })).status, 404);
  assert.equal((await reader.post('/', request)).status, 403);
  assert.equal((await stranger.post('/', request)).status, 403);
  assert.equal(create.mock.callCount(), 0);
});

test('one project tab is shared by project readers and excluded from task pickers', async () => {
  const tab = { ...campaign, name: project.name };
  for (const status of [201, 200]) {
    const response = await owner.post('/', request);
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), tab);
  }
  assert.equal(create.mock.callCount(), 0);
  const path = '/?includeProjectBoards=true';
  const tasks = { ...kanban, type: 'kanban' };
  assert.deepEqual(await (await reader.get(path)).json(), [tasks, tab]);
  assert.deepEqual(await (await stranger.get(path)).json(), [tasks]);
  assert.deepEqual(await (await owner.get('/')).json(), [kanban]);
});

test('legacy and explicit Kanban creation use the task workflow', async () => {
  for (const type of [undefined, 'kanban']) {
    const response = await owner.post('/', { name: kanban.name, type });
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), { ...kanban, type: 'kanban' });
  }
  assert.equal(create.mock.callCount(), 2);
});

test('creating a Kanban in a filtered project checks access before inserting it', async () => {
  const body = { type: 'kanban', projectId: project.id };
  assert.equal((await reader.post('/', body)).status, 403);
  assert.equal(create.mock.callCount(), 0);
  assert.equal((await owner.post('/', body)).status, 201);
  assert.equal(create.mock.calls[0].arguments[5], project.id);
});
