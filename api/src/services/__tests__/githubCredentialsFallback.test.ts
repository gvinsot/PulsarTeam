import test, { mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as realDb from '../database.js';

// Control the OAuth resolver; keep the rest of database.js real (its full export
// surface is needed by github.ts's transitive imports).
const dbState: { hit: Awaited<ReturnType<typeof realDb.resolveOAuthTokenRecord>> | null } = {
  hit: null,
};
let agentSkills = ['skill-github'];
let boardPlugins = ['skill-github'];
let exists = true;
const scopes: Array<[string | null, string | null]> = [];
beforeEach(() => {
  agentSkills = ['skill-github'];
  boardPlugins = ['skill-github'];
  exists = true;
  scopes.length = 0;
});
mock.module('../database.js', {
  namedExports: {
    ...realDb,
    getAgentById: async (id: string) =>
      exists ? { id, skills: agentSkills, boardId: 'actual-board' } : null,
    getBoardById: async (id: string) => ({ id, plugins: boardPlugins }),
    resolveOAuthTokenRecord: async (
      _provider: string,
      agentId: string | null,
      boardId: string | null
    ) => {
      scopes.push([agentId, boardId]);
      return dbState.hit;
    },
  },
});

const { getGitHubCredentialsForAgent } = await import('../../routes/github.js');
const { invalidateSecret } = await import('../../secrets.js');

const realFetch = globalThis.fetch;

/**
 * Stub the GitHub `GET /user` liveness check. `status` is what the API returns
 * for the token (200 = usable, 401 = dead); 'network' throws to simulate a
 * transient failure. Restored via t.after(restoreFetch) in each case.
 */
function stubTokenCheck(status: number | 'network') {
  globalThis.fetch = (async () => {
    if (status === 'network') throw new Error('ECONNRESET');
    return new Response('{}', { status });
  }) as typeof fetch;
}
function restoreFetch() {
  globalThis.fetch = realFetch;
}

function setEnvToken(token: string | undefined, user?: string) {
  if (token === undefined) delete process.env.GITHUB_TOKEN;
  else process.env.GITHUB_TOKEN = token;
  if (user === undefined) delete process.env.GITHUB_USER;
  else process.env.GITHUB_USER = user;
  invalidateSecret('GITHUB_TOKEN'); // readSecret caches — clear between cases
}

test('a usable per-scope OAuth token wins over the server GITHUB_TOKEN', async t => {
  dbState.hit = {
    accessToken: 'oauth-tok',
    scopeType: 'board',
    record: {
      provider: 'github',
      scopeType: 'board',
      scopeId: 'actual-board',
      accessToken: 'oauth-tok',
      meta: { login: 'octocat' },
    },
  };
  setEnvToken('server-pat', 'serverbot');
  stubTokenCheck(200); // GitHub accepts the OAuth token
  t.after(restoreFetch);
  const creds = await getGitHubCredentialsForAgent('agent-1', 'board-1');
  assert.deepEqual(creds, { token: 'oauth-tok', login: 'octocat', provider: 'github' });
});

test('a dead OAuth token requires reconnect even with a server GITHUB_TOKEN', async t => {
  dbState.hit = {
    accessToken: 'expired-tok',
    scopeType: 'board',
    record: {
      provider: 'github',
      scopeType: 'board',
      scopeId: 'actual-board',
      accessToken: 'oauth-tok',
      meta: { login: 'octocat' },
    },
  };
  setEnvToken('server-pat', 'serverbot');
  stubTokenCheck(401); // GitHub rejects the expired OAuth token
  t.after(restoreFetch);
  await assert.rejects(getGitHubCredentialsForAgent('agent-1b', 'board-1b'), {
    code: 'GITHUB_RECONNECT_REQUIRED',
  });
});

test('a dead OAuth token without a server fallback requires reconnection', async t => {
  dbState.hit = {
    accessToken: 'expired-tok',
    scopeType: 'board',
    record: {
      provider: 'github',
      scopeType: 'board',
      scopeId: 'actual-board',
      accessToken: 'oauth-tok',
      meta: { login: 'octocat' },
    },
  };
  setEnvToken(undefined); // no server token → nothing better to switch to
  stubTokenCheck(401);
  t.after(restoreFetch);
  await assert.rejects(getGitHubCredentialsForAgent('agent-1c', 'board-1c'), {
    name: 'GitHubReconnectRequiredError',
    code: 'GITHUB_RECONNECT_REQUIRED',
  });
});

test('usable and ambiguous tokens without a fallback are preserved', async t => {
  dbState.hit = {
    accessToken: 'oauth-tok',
    scopeType: 'agent',
    record: {
      provider: 'github',
      scopeType: 'board',
      scopeId: 'actual-board',
      accessToken: 'oauth-tok',
      meta: { login: 'octocat' },
    },
  };
  setEnvToken(undefined);
  t.after(restoreFetch);
  for (const status of [200, 403, 429, 503, 'network'] as const) {
    stubTokenCheck(status);
    const creds = await getGitHubCredentialsForAgent('agent-no-fallback', null);
    assert.equal(creds?.token, 'oauth-tok');
  }
});

test('a transient liveness-check failure keeps the OAuth token (no false fallback)', async t => {
  dbState.hit = {
    accessToken: 'oauth-tok',
    scopeType: 'board',
    record: {
      provider: 'github',
      scopeType: 'board',
      scopeId: 'actual-board',
      accessToken: 'oauth-tok',
      meta: { login: 'octocat' },
    },
  };
  setEnvToken('server-pat', 'serverbot');
  stubTokenCheck('network'); // check itself errors out — token is not proven dead
  t.after(restoreFetch);
  const creds = await getGitHubCredentialsForAgent('agent-1d', 'board-1d');
  assert.deepEqual(creds, { token: 'oauth-tok', login: 'octocat', provider: 'github' });
});

test('never releases server GITHUB_TOKEN when no OAuth token', async () => {
  dbState.hit = null;
  setEnvToken('server-pat', 'serverbot');
  const creds = await getGitHubCredentialsForAgent('agent-2', 'board-2');
  assert.equal(creds, null);
});

test('never releases server token without GITHUB_USER', async () => {
  dbState.hit = null;
  setEnvToken('server-pat'); // no user
  const creds = await getGitHubCredentialsForAgent('agent-3', null);
  assert.equal(creds, null);
});

test('a whitespace-only GITHUB_TOKEN is treated as unset', async () => {
  dbState.hit = null;
  setEnvToken('   ');
  const creds = await getGitHubCredentialsForAgent('agent-4', null);
  assert.equal(creds, null);
});

test('returns null when neither an OAuth token nor GITHUB_TOKEN exists', async () => {
  dbState.hit = null;
  setEnvToken(undefined);
  const creds = await getGitHubCredentialsForAgent('agent-5', 'board-5');
  assert.equal(creds, null);
});

test('detached plugins never consult stored OAuth connections', async () => {
  agentSkills = [];
  boardPlugins = [];
  setEnvToken('server-pat');
  assert.equal(await getGitHubCredentialsForAgent('agent', 'foreign-board'), null);
  assert.deepEqual(scopes, []);
});
test('only attached scopes on the persisted agent board participate', async () => {
  dbState.hit = null;
  agentSkills = [];
  await getGitHubCredentialsForAgent('agent', 'foreign-board');
  assert.deepEqual(scopes.pop(), [null, 'actual-board']);
  agentSkills = ['skill-github'];
  boardPlugins = [];
  await getGitHubCredentialsForAgent('agent', 'foreign-board');
  assert.deepEqual(scopes.pop(), ['agent', null]);
});
test('unknown or missing agent cannot select a board token', async () => {
  exists = false;
  assert.equal(await getGitHubCredentialsForAgent('missing', 'actual-board'), null);
  assert.equal(await getGitHubCredentialsForAgent(null, 'actual-board'), null);
  assert.deepEqual(scopes, []);
});

test('internal runner endpoint rechecks detachment', async () => {
  const { internalRunnerGithubRoutes } = await import('../../routes/internalRunnerGithub.js');
  const { createRouteHarness, harnessUser } = await import('./helpers/routeHarness.js');
  const http = createRouteHarness(internalRunnerGithubRoutes(), harnessUser());
  agentSkills = [];
  boardPlugins = [];
  const result = await http.get('/agents/agent');
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { configured: false });
  assert.equal(result.headers.get('cache-control'), 'no-store');
});
