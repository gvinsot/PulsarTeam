/**
 * Deploy pause (services/deployPause.ts): the PulsarCD pre hook stops the
 * running tasks of one environment, the post hook restarts exactly those, and
 * a pause whose post hook never ran lifts by itself.
 */
import test, { mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import express from 'express';
import { makeTaskDbFake } from './helpers/taskDbFake.js';

process.env.APP_ENVIRONMENT = 'prod';
process.env.JWT_SECRET = 'test-jwt-secret-for-deploy-pause';
delete process.env.DEPLOY_CONTROL_TOKEN;

const realDb = await import('../database.js');
const { rows, exports: taskDbFake } = makeTaskDbFake();
const settings = new Map<string, unknown>();
mock.module('../database.js', {
  namedExports: {
    ...realDb,
    ...taskDbFake,
    getSettingAsync: async (key: string) => settings.get(key) ?? null,
    setSetting: async (key: string, value: unknown) => {
      settings.set(key, value);
    },
    getRunningTasksForEnvironment: async (env: string) =>
      [...rows.values()].filter(
        t => t.actionRunning === true && !t.deletedAt && t.environment === env
      ),
  },
});

const pause = await import('../deployPause.js');
const { internalDeployPauseRoutes } = await import('../../routes/internalDeployPause.js');
const { authenticateDeployControl, expectedDeployControlToken } =
  await import('../../middleware/deployControlAuth.js');

const emitted: string[] = [];
function fakeManager(): any {
  return {
    agents: new Map(),
    executionManager: null,
    abortControllers: new Map(),
    _taskResumeFailures: new Map(),
    _emit: (event: string) => emitted.push(event),
    _sanitize: (a: unknown) => a,
    setTaskStatus: async (_agentId: string, taskId: string, status: string) => {
      const t = rows.get(taskId);
      t.status = status;
      t.startedAt = null;
    },
  };
}

function runningTask(id: string, env = 'prod', extra: Record<string, unknown> = {}) {
  rows.set(id, {
    id,
    text: `task ${id}`,
    agentId: 'owner',
    assignee: 'dev-1',
    status: 'execute',
    environment: env,
    actionRunning: true,
    actionRunningAgentId: 'dev-1',
    actionRunningMode: 'decide',
    startedAt: new Date().toISOString(),
    executionStatus: null,
    history: [],
    ...extra,
  });
}

beforeEach(() => {
  rows.clear();
  settings.clear();
  emitted.length = 0;
  pause._resetDeployPauseCache();
});

test('pause stops the running tasks of its environment only and gates new work', async () => {
  runningTask('t1');
  runningTask('t2');
  runningTask('qa1', 'qa');
  const mgr = fakeManager();

  const { state, stopped } = await pause.pauseForDeploy(mgr, { ttlSeconds: 600 });

  assert.deepEqual(stopped.sort(), ['t1', 't2']);
  assert.deepEqual(state.taskIds.sort(), ['t1', 't2']);
  for (const id of ['t1', 't2']) {
    const t = rows.get(id);
    assert.equal(t.executionStatus, 'stopped');
    assert.equal(t.actionRunning, false);
    assert.equal(t.history.at(-1).by, pause.DEPLOY_PAUSE_ACTOR);
  }
  assert.equal(rows.get('qa1').actionRunning, true, 'a sibling environment is left alone');
  assert.equal(await pause.isDeployPaused('prod'), true);
  assert.equal(await pause.isDeployPaused('qa'), false);
});

test('resume restarts only the tasks the pause stopped and nobody touched since', async () => {
  runningTask('t1');
  runningTask('t2');
  runningTask('t3');
  rows.set('manual', {
    id: 'manual',
    agentId: 'owner',
    status: 'execute',
    environment: 'prod',
    executionStatus: 'stopped',
    history: [{ type: 'stopped', by: 'alice' }],
  });
  const mgr = fakeManager();
  await pause.pauseForDeploy(mgr);

  // During the deploy a user stops t2 themselves and deletes t3.
  rows.get('t2').history.push({ type: 'stopped', by: 'alice' });
  rows.get('t3').deletedAt = new Date().toISOString();

  const result = await pause.resumeAfterDeploy(mgr);

  assert.equal(result.wasPaused, true);
  assert.deepEqual(result.resumed, ['t1']);
  assert.deepEqual(result.skipped.sort(), ['t2', 't3']);
  assert.equal(rows.get('t1').executionStatus, null);
  assert.ok(rows.get('t1').startedAt, 'startedAt re-stamped so the loop resumes it');
  assert.equal(rows.get('t2').executionStatus, 'stopped');
  assert.equal(rows.get('manual').executionStatus, 'stopped', 'never part of the pause');
  assert.equal(await pause.isDeployPaused('prod'), false);
});

test('a repeated pause extends the deadline and keeps the tasks already stopped', async () => {
  runningTask('t1');
  const mgr = fakeManager();
  const first = await pause.pauseForDeploy(mgr, { ttlSeconds: 60 });
  runningTask('t2');
  const second = await pause.pauseForDeploy(mgr, { ttlSeconds: 600 });

  assert.deepEqual(second.stopped, ['t2']);
  assert.deepEqual(second.state.taskIds.sort(), ['t1', 't2']);
  assert.equal(second.state.pausedAt, first.state.pausedAt);
  assert.ok(Date.parse(second.state.expiresAt) > Date.parse(first.state.expiresAt));
});

test('an expired pause stops gating and is resumed by the task loop', async () => {
  runningTask('t1');
  const mgr = fakeManager();
  await pause.pauseForDeploy(mgr);
  const key = 'deploy_pause:prod';
  settings.set(key, {
    ...(settings.get(key) as object),
    expiresAt: new Date(Date.now() - 1000).toISOString(),
  });
  pause._resetDeployPauseCache();

  assert.equal(await pause.isDeployPaused('prod'), false, 'an expired pause no longer blocks');
  assert.equal(await pause.expireDeployPauseIfDue(mgr, 'prod'), true);
  assert.equal(rows.get('t1').executionStatus, null);
  assert.equal(settings.get(key), null);
  assert.equal(await pause.expireDeployPauseIfDue(mgr, 'prod'), false, 'nothing left to expire');
});

test('TTL is clamped and malformed records are ignored', () => {
  assert.equal(pause.clampTtlSeconds(undefined), pause.DEPLOY_PAUSE_DEFAULT_TTL_SECONDS);
  assert.equal(pause.clampTtlSeconds(5), pause.DEPLOY_PAUSE_MIN_TTL_SECONDS);
  assert.equal(pause.clampTtlSeconds(10 ** 9), pause.DEPLOY_PAUSE_MAX_TTL_SECONDS);
  assert.equal(pause.parseDeployPauseState('garbage'), null);
  assert.equal(pause.parseDeployPauseState({ environment: 'prod', expiresAt: 'nope' }), null);
});

// ── HTTP surface ────────────────────────────────────────────────────────────

async function withApp(fn: (base: string) => Promise<void>) {
  const app = express();
  app.use(express.json());
  app.use('/dp', authenticateDeployControl, internalDeployPauseRoutes(fakeManager()));
  const server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address() as { port: number };
  try {
    await fn(`http://127.0.0.1:${port}/dp`);
  } finally {
    server.close();
  }
}

const token = createHmac('sha256', process.env.JWT_SECRET as string)
  .update('pulsarteam-deploy-control')
  .digest('hex');
const auth = (t: string) => ({
  'content-type': 'application/json',
  authorization: `Bearer ${t}`,
});

test('the token is derived from JWT_SECRET like the deploy hook does', () => {
  assert.equal(expectedDeployControlToken(), token);
});

test('routes refuse a missing or wrong token (the runners\u2019 key included)', async () => {
  await withApp(async base => {
    assert.equal((await fetch(base)).status, 401);
    const wrong = await fetch(`${base}/pause`, {
      method: 'POST',
      headers: auth('nope'),
      body: '{}',
    });
    assert.equal(wrong.status, 403);
  });
});

test('pause / status / resume round-trip over HTTP', async () => {
  runningTask('t1');
  await withApp(async base => {
    const paused = await fetch(`${base}/pause`, {
      method: 'POST',
      headers: auth(token),
      body: JSON.stringify({ environment: 'prod', ttlSeconds: 900, reason: 'deploy 42' }),
    });
    assert.equal(paused.status, 200);
    const body = await paused.json();
    assert.equal(body.paused, true);
    assert.deepEqual(body.stopped, ['t1']);
    assert.equal(body.state.reason, 'deploy 42');

    const status = await (await fetch(base, { headers: auth(token) })).json();
    assert.equal(status.paused, true);
    assert.deepEqual(status.running, []);

    const resumed = await (
      await fetch(`${base}/resume`, { method: 'POST', headers: auth(token), body: '{}' })
    ).json();
    assert.deepEqual(resumed.resumed, ['t1']);
  });
});

test('a hook cannot pause another environment than the one this replica serves', async () => {
  await withApp(async base => {
    const res = await fetch(`${base}/pause`, {
      method: 'POST',
      headers: auth(token),
      body: JSON.stringify({ environment: 'qa' }),
    });
    assert.equal(res.status, 409);
    assert.equal(settings.size, 0);
  });
});

test('the task loop starts nothing while paused, and runs again once resumed', async () => {
  const { AgentManager } = await import('../agentManager.js');
  const mockIo = { emit() {}, to: () => ({ emit() {} }) };
  const mgr: any = new AgentManager(mockIo, null, null, null);
  mgr._loopProcessing = new Set();
  mgr._staleActionCleanupDone = true;
  const ticks = mock.method(mgr, '_recheckConditionalTransitions', () => {});

  await pause.pauseForDeploy(fakeManager());
  mgr._processNextPendingTasks();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(ticks.mock.callCount(), 0, 'no recheck / resume during the pause');

  await pause.resumeAfterDeploy(fakeManager());
  mgr._processNextPendingTasks();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(ticks.mock.callCount(), 1);
});
