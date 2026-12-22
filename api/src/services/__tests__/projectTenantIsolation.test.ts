import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import type { RequestHandler, Router } from 'express';
import { createRouteHarness, harnessUser } from './helpers/routeHarness.js';

const projectListCalls: any[][] = [];
const projectResourceCalls: Record<string, any[][]> = {
  boards: [],
  repos: [],
  storages: [],
};
const poolQueries: Array<{ sql: string; params: any[] }> = [];

const pool = {
  query: async (sql: string, params: any[] = []) => {
    poolQueries.push({ sql, params });
    if (sql.includes('COUNT(deleted_at)')) {
      return { rows: [{ total: '12', deleted: '4', recent: '1' }] };
    }
    return { rows: [] };
  },
};

mock.module('../database.js', {
  namedExports: {
    getPool: () => pool,
    getAllBoards: async () => [],
    getBoardsByUser: async () => [{ id: 'board-A' }],
    getBoardById: async () => null,
    getLlmConfig: async () => null,
    rowToTask: (row: any) => row,
    getOAuthToken: () => null,
    // lib/agentAccess.ts (pulled in by routes/tasks.ts for the task guard)
    // imports this at module load, so the fake must provide it even though the
    // isolation tests never reach an agent-scoped decision.
    getAgentById: async () => null,
    getTaskById: async () => null,
    updateTaskExecutionStatus: async () => {},
    saveTaskToDb: async () => {},
    updateTaskFields: async () => null,
    markTaskCommitRunEnded: async () => {},
    appendTaskComment: async () => null,
    deleteTaskComment: async () => null,
    getTaskTokenUsage: async () => [],
    getTasksByAssignee: async () => [],
    getTasksByAgent: async () => [],
    getTasksByBoard: async () => [],
    // Recurring-rule routes live in routes/tasks.ts too; they are never reached
    // by these tests, but the module must still resolve every import.
    getTaskTemplates: async () => [],
    getTaskTemplateById: async () => null,
    getOccurrencesForTemplate: async () => [],
    countUnfinishedOccurrences: async () => 0,
    getProjectsForUser: async (...args: any[]) => {
      projectListCalls.push(args);
      return [{ id: 'proj-A', name: 'Project A', owner_id: 'user-A' }];
    },
    getProjectByName: async () => null,
    createProject: async () => null,
    updateProject: async () => null,
    deleteProject: async () => true,
    getBoardsForProject: async (...args: any[]) => {
      projectResourceCalls.boards.push(args);
      return [];
    },
    setBoardProject: async () => true,
    getReposForBoard: async () => [],
    getReposForProject: async (...args: any[]) => {
      projectResourceCalls.repos.push(args);
      return [];
    },
    getAccessibleBoardRepos: async () => [],
    getStoragesForBoard: async () => [],
    getStoragesForProject: async (...args: any[]) => {
      projectResourceCalls.storages.push(args);
      return [];
    },
    // services/projectTransfer.ts (the export/import routes) imports these at
    // module load. These tests never call those routes, but the module must
    // still resolve every import.
    getAgentsByBoard: async () => [],
    getAllLlmConfigs: async () => [],
    createBoard: async () => null,
    updateBoard: async () => null,
  },
});

mock.module('../../middleware/auth.js', {
  namedExports: {
    requireRole: () => (_req: any, _res: any, next: any) => next(),
    // Imported by lib/agentAccess.ts at module load (routes/tasks.ts now routes
    // its task guard through it); unused by these tests.
    sessionUser: (req: any) => req.user || null,
  },
});

// Authorization helpers were split out of auth.js into authz.js. tasks.ts still
// calls checkBoardAccess directly, while projects.ts mounts the middleware
// factories authorizeProjectAccess/authorizeBoardAccess — all must be stubbed
// on the authz module. The middleware stubs deny access (403) so the isolation
// tests observe the same "no leakage" behavior the real checks enforce.
const denyMiddleware = (_req: any, res: any) => res.status(403).json({ error: 'Access denied' });
mock.module('../../middleware/authz.js', {
  namedExports: {
    checkBoardAccess: async () => ({ ok: false, status: 403, error: 'Access denied' }),
    checkProjectAccess: async () => ({ ok: false, status: 403, error: 'Access denied' }),
    authorizeBoardAccess: () => denyMiddleware,
    authorizeProjectAccess: () => denyMiddleware,
  },
});

mock.module('../agentManager/tasks.js', {
  namedExports: {
    setTaskSignal: () => {},
    clearTaskSignal: () => {},
  },
});

const { projectRoutes } = await import('../../routes/projects.js');
const { default: taskRoutes } = await import('../../routes/tasks.js');

// The listen/fetch/close plumbing this file used to carry now lives in
// helpers/routeHarness.ts, where it also gained the HTTP method, a JSON body
// and `as(user)` — the pieces an authorization test needs to replay the same
// request under a second identity. 'user-A' with role 'basic' is the tenant
// these assertions are written around.
function request(router: Router | RequestHandler, path: string): Promise<Response> {
  return createRouteHarness(router, harnessUser({ userId: 'user-A', role: 'basic' })).get(path);
}

test('GET /projects lists and enriches only projects accessible to the caller', async () => {
  // The three managers are only reached by the export/import routes, which this
  // test never calls — GET /projects goes straight to the database mocks above.
  const response = await request(projectRoutes(null as never, null as never, null as never), '/');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), [
    {
      id: 'proj-A',
      name: 'Project A',
      owner_id: 'user-A',
      boardCount: 0,
      repoCount: 0,
      storageCount: 0,
    },
  ]);
  assert.deepEqual(projectListCalls, [['user-A', 'basic']]);
  assert.deepEqual(projectResourceCalls.boards, [['proj-A', 'user-A', 'basic']]);
  assert.deepEqual(projectResourceCalls.repos, [['proj-A', 'user-A', 'basic']]);
  assert.deepEqual(projectResourceCalls.storages, [['proj-A', 'user-A', 'basic']]);
});

test('GET /tasks/project-stats filters project metadata as well as task counts', async () => {
  poolQueries.length = 0;
  const response = await request(taskRoutes, '/project-stats?days=30');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { projects: [] });

  assert.equal(poolQueries.length, 2);
  assert.match(poolQueries[0].sql, /WHERE p\.owner_id = \$2/);
  assert.match(poolQueries[0].sql, /visible_b\.project_id = p\.id AND visible_b\.id = ANY\(\$1\)/);
  assert.deepEqual(poolQueries[0].params, [['board-A'], 'user-A']);
  assert.deepEqual(poolQueries[1].params, [['board-A'], 30]);
});

test('GET /tasks/stats uses one scoped aggregate for all counts and the 30-day rate', async () => {
  poolQueries.length = 0;
  const response = await request(taskRoutes, '/stats');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    total: 12,
    active: 8,
    deleted: 4,
    deletionRate30d: 8.33,
  });
  assert.equal(poolQueries.length, 1);
  assert.match(poolQueries[0].sql, /is_template IS NOT TRUE AND board_id = ANY\(\$1\)/);
  assert.deepEqual(poolQueries[0].params, [['board-A']]);
});
