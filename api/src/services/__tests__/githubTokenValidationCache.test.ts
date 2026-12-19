/**
 * GitHub token validation cache.
 *
 * `getGitHubCredentialsForAgent` runs when a chat message is prepared and again
 * on every tool round. It used to send a `GET /user` liveness probe each time,
 * so an agent with the GitHub plugin waited on GitHub before even a local file
 * read. These tests pin the cache that replaced that:
 *   - successive and concurrent resolutions share one probe;
 *   - plugin attachment and token resolution are still checked on every call;
 *   - removal, rotation, a 401, TTL/expiry and explicit invalidation all force
 *     a fresh probe; ambiguous results (network, 5xx) are never cached;
 *   - verdicts never leak across agents or boards.
 * It also prints the before/after numbers for a 20-turn scenario.
 */

import test, { mock, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as realDb from '../database.js';
import type { OAuthTokenRecord } from '../database.js';

process.env.JWT_SECRET = 'github-validation-cache-test-secret';
delete process.env.GITHUB_TOKEN;
delete process.env.GITHUB_TOKEN_VALIDATION_TTL_MS;

// ------------------------------------------------------------------ fake DB

interface FakeAgent {
  id: string;
  skills: string[];
  boardId: string | null;
}
const agents = new Map<string, FakeAgent>();
const boards = new Map<string, { id: string; plugins: string[] }>();
/** Stored tokens keyed `scopeType:scopeId`. */
const tokens = new Map<string, OAuthTokenRecord>();
let resolveCalls = 0;

mock.module('../database.js', {
  namedExports: {
    ...realDb,
    getAgentById: async (id: string) => agents.get(id) ?? null,
    getBoardById: async (id: string) => boards.get(id) ?? null,
    listOAuthTokensByProvider: async () => [...tokens.values()],
    getOAuthToken: (_p: string, scopeType: string, scopeId: string) =>
      tokens.get(`${scopeType}:${scopeId}`) ?? null,
    storeOAuthToken: async (rec: OAuthTokenRecord) => {
      tokens.set(`${rec.scopeType}:${rec.scopeId}`, { ...rec });
    },
    deleteOAuthToken: async (_p: string, scopeType: string, scopeId: string) => {
      tokens.delete(`${scopeType}:${scopeId}`);
    },
    // Same order as the real resolver: agent scope first, then board scope.
    resolveOAuthTokenRecord: async (
      _provider: string,
      agentId: string | null,
      boardId: string | null
    ) => {
      resolveCalls++;
      const record =
        (agentId && tokens.get(`agent:${agentId}`)) || (boardId && tokens.get(`board:${boardId}`));
      if (!record) return null;
      return { accessToken: record.accessToken, scopeType: record.scopeType, record };
    },
  },
});

const {
  getGitHubCredentialsForAgent,
  invalidateGitHubTokenValidation,
  resetGitHubTokenValidationCache,
} = await import('../../routes/github.js');

// ------------------------------------------------------------- fake GitHub

const realFetch = globalThis.fetch;
/** `GET /user` probes received, by bearer token. */
let probes: string[] = [];
/** Per-token answer; default 200. 'network' throws a non-transient error. */
let answer: (token: string) => number | 'network' = () => 200;
let latencyMs = 0;

function installGitHub() {
  globalThis.fetch = (async (url: unknown, opts: { headers?: Record<string, string> } = {}) => {
    const href = String(url);
    if (href !== 'https://api.github.com/user') throw new Error(`unexpected fetch: ${href}`);
    const token = String(opts.headers?.Authorization || '').replace('Bearer ', '');
    probes.push(token);
    if (latencyMs) await new Promise(r => setTimeout(r, latencyMs));
    const status = answer(token);
    if (status === 'network') throw new Error('boom');
    return new Response('{}', { status });
  }) as typeof fetch;
}

function seedToken(scopeType: 'agent' | 'board', scopeId: string, accessToken: string, extra = {}) {
  tokens.set(`${scopeType}:${scopeId}`, {
    provider: 'github',
    scopeType,
    scopeId,
    accessToken,
    meta: {},
    ...extra,
  } as OAuthTokenRecord);
}

beforeEach(() => {
  agents.clear();
  boards.clear();
  tokens.clear();
  probes = [];
  answer = () => 200;
  latencyMs = 0;
  resolveCalls = 0;
  delete process.env.GITHUB_TOKEN_VALIDATION_TTL_MS;
  resetGitHubTokenValidationCache();
  installGitHub();
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

function agentWithOwnToken(id = 'agent-a', token = 'tok-a') {
  agents.set(id, { id, skills: ['skill-github'], boardId: null });
  seedToken('agent', id, token);
}

// -------------------------------------------------------------------- tests

test('20 successive turns: one GET /user instead of 20, and faster preparation', async () => {
  latencyMs = 15;
  agentWithOwnToken();

  async function scenario(): Promise<{ probes: number; ms: number }> {
    resetGitHubTokenValidationCache();
    probes = [];
    const started = performance.now();
    for (let turn = 0; turn < 20; turn++) {
      const creds = await getGitHubCredentialsForAgent('agent-a');
      assert.equal(creds?.token, 'tok-a');
    }
    return { probes: probes.length, ms: Math.round(performance.now() - started) };
  }

  // "Before": TTL 0 disables the positive cache — the pre-change behaviour.
  process.env.GITHUB_TOKEN_VALIDATION_TTL_MS = '0';
  const before = await scenario();
  delete process.env.GITHUB_TOKEN_VALIDATION_TTL_MS;
  const after = await scenario();

  console.log(
    `[bench] 20 turns, ${latencyMs}ms GET /user — before: ${before.probes} calls / ${before.ms}ms, ` +
      `after: ${after.probes} call(s) / ${after.ms}ms`
  );
  assert.equal(before.probes, 20);
  assert.equal(after.probes, 1);
  assert.ok(after.ms < before.ms, `expected ${after.ms}ms < ${before.ms}ms`);
  // The cache never skips authorization: every turn still resolved the token.
  assert.equal(resolveCalls, 40);
});

test('concurrent resolutions share a single in-flight probe', async () => {
  latencyMs = 20;
  agentWithOwnToken();
  const results = await Promise.all(
    Array.from({ length: 10 }, () => getGitHubCredentialsForAgent('agent-a'))
  );
  assert.ok(results.every(r => r?.token === 'tok-a'));
  assert.equal(probes.length, 1);
});

test('concurrent probes are shared even when the cache is disabled', async () => {
  process.env.GITHUB_TOKEN_VALIDATION_TTL_MS = '0';
  latencyMs = 20;
  agentWithOwnToken();
  await Promise.all(Array.from({ length: 5 }, () => getGitHubCredentialsForAgent('agent-a')));
  assert.equal(probes.length, 1);
  await getGitHubCredentialsForAgent('agent-a');
  assert.equal(probes.length, 2, 'nothing cached with TTL 0');
});

test('removing the plugin stops credentials at once and drops the verdict', async () => {
  agentWithOwnToken();
  assert.equal((await getGitHubCredentialsForAgent('agent-a'))?.token, 'tok-a');
  const agent = agents.get('agent-a');
  assert.ok(agent);
  agent.skills = [];
  assert.equal(await getGitHubCredentialsForAgent('agent-a'), null);
  agent.skills = ['skill-github'];
  await getGitHubCredentialsForAgent('agent-a');
  assert.equal(probes.length, 2, 're-attaching re-validates the token');
});

test('removing the board plugin stops board-scoped credentials at once', async () => {
  agents.set('agent-b', { id: 'agent-b', skills: [], boardId: 'board-1' });
  boards.set('board-1', { id: 'board-1', plugins: ['skill-github'] });
  seedToken('board', 'board-1', 'tok-board');
  assert.equal((await getGitHubCredentialsForAgent('agent-b'))?.token, 'tok-board');
  const board = boards.get('board-1');
  assert.ok(board);
  board.plugins = [];
  assert.equal(await getGitHubCredentialsForAgent('agent-b'), null);
  board.plugins = ['skill-github'];
  await getGitHubCredentialsForAgent('agent-b');
  assert.equal(probes.length, 2);
});

test('a deleted token is not served from the cache', async () => {
  agentWithOwnToken();
  await getGitHubCredentialsForAgent('agent-a');
  tokens.delete('agent:agent-a');
  assert.equal(await getGitHubCredentialsForAgent('agent-a'), null);
});

test('token rotation re-validates the new token and forgets the old one', async () => {
  agentWithOwnToken('agent-a', 'tok-v1');
  await getGitHubCredentialsForAgent('agent-a');
  seedToken('agent', 'agent-a', 'tok-v2');
  assert.equal((await getGitHubCredentialsForAgent('agent-a'))?.token, 'tok-v2');
  assert.deepEqual(probes, ['tok-v1', 'tok-v2']);
  // Rolling back to v1 must not reuse its earlier verdict.
  seedToken('agent', 'agent-a', 'tok-v1');
  await getGitHubCredentialsForAgent('agent-a');
  assert.deepEqual(probes, ['tok-v1', 'tok-v2', 'tok-v1']);
});

test('a 401 purges the verdict and requires reconnection', async () => {
  process.env.GITHUB_TOKEN_VALIDATION_TTL_MS = '20';
  agentWithOwnToken();
  await getGitHubCredentialsForAgent('agent-a');
  await new Promise(r => setTimeout(r, 30)); // verdict expired
  answer = () => 401;
  await assert.rejects(getGitHubCredentialsForAgent('agent-a'), {
    code: 'GITHUB_RECONNECT_REQUIRED',
  });
  await assert.rejects(getGitHubCredentialsForAgent('agent-a'), {
    code: 'GITHUB_RECONNECT_REQUIRED',
  });
  assert.equal(probes.length, 3, 'a rejected token is probed again, never cached');
});

test('network errors and 5xx keep the token but are never cached', async () => {
  agentWithOwnToken();
  for (const status of ['network', 503, 429] as const) {
    answer = () => status;
    assert.equal((await getGitHubCredentialsForAgent('agent-a'))?.token, 'tok-a');
  }
  const ambiguous = probes.length;
  answer = () => 200;
  await getGitHubCredentialsForAgent('agent-a');
  await getGitHubCredentialsForAgent('agent-a');
  assert.equal(probes.length, ambiguous + 1, 'first 2xx is probed, then cached');
});

test('verdicts expire after the TTL and never outlive the token', async () => {
  process.env.GITHUB_TOKEN_VALIDATION_TTL_MS = '20';
  agentWithOwnToken();
  await getGitHubCredentialsForAgent('agent-a');
  await getGitHubCredentialsForAgent('agent-a');
  assert.equal(probes.length, 1);
  await new Promise(r => setTimeout(r, 30));
  await getGitHubCredentialsForAgent('agent-a');
  assert.equal(probes.length, 2);

  delete process.env.GITHUB_TOKEN_VALIDATION_TTL_MS; // 60s TTL
  seedToken('agent', 'agent-a', 'tok-expiring', { expiresAt: Date.now() + 20 });
  await getGitHubCredentialsForAgent('agent-a');
  await new Promise(r => setTimeout(r, 30));
  await getGitHubCredentialsForAgent('agent-a');
  assert.deepEqual(probes.slice(2), ['tok-expiring', 'tok-expiring']);
});

test('explicit invalidation (disconnect) forces a fresh probe, even mid-flight', async () => {
  agentWithOwnToken();
  await getGitHubCredentialsForAgent('agent-a');
  invalidateGitHubTokenValidation('agent', 'agent-a');
  await getGitHubCredentialsForAgent('agent-a');
  assert.equal(probes.length, 2);

  // A probe that started before the invalidation must not re-cache its verdict.
  invalidateGitHubTokenValidation('agent', 'agent-a');
  latencyMs = 20;
  const inFlight = getGitHubCredentialsForAgent('agent-a');
  await new Promise(r => setTimeout(r, 5));
  invalidateGitHubTokenValidation('agent', 'agent-a');
  await inFlight;
  latencyMs = 0;
  await getGitHubCredentialsForAgent('agent-a');
  assert.equal(probes.length, 4);
});

test('verdicts are isolated per agent connection, even for an identical token', async () => {
  agentWithOwnToken('agent-a', 'same-token');
  agentWithOwnToken('agent-c', 'same-token');
  await getGitHubCredentialsForAgent('agent-a');
  await getGitHubCredentialsForAgent('agent-c');
  assert.equal(probes.length, 2);
  // A 401 seen through one connection invalidates that token everywhere.
  invalidateGitHubTokenValidation('agent', 'agent-a');
  answer = () => 401;
  await assert.rejects(getGitHubCredentialsForAgent('agent-a'), {
    code: 'GITHUB_RECONNECT_REQUIRED',
  });
  // agent-c's cached verdict was for the same (now dead) token: it re-probes.
  await assert.rejects(getGitHubCredentialsForAgent('agent-c'), {
    code: 'GITHUB_RECONNECT_REQUIRED',
  });
  assert.equal(probes.length, 4);
});

test('verdicts are isolated per board; agents on one board share its connection', async () => {
  boards.set('board-1', { id: 'board-1', plugins: ['skill-github'] });
  boards.set('board-2', { id: 'board-2', plugins: ['skill-github'] });
  seedToken('board', 'board-1', 'tok-b1');
  seedToken('board', 'board-2', 'tok-b2');
  agents.set('x1', { id: 'x1', skills: [], boardId: 'board-1' });
  agents.set('x2', { id: 'x2', skills: [], boardId: 'board-1' });
  agents.set('y1', { id: 'y1', skills: [], boardId: 'board-2' });
  agents.set('z1', { id: 'z1', skills: [], boardId: 'board-3' }); // no plugin anywhere

  assert.equal((await getGitHubCredentialsForAgent('x1'))?.token, 'tok-b1');
  assert.equal((await getGitHubCredentialsForAgent('x2'))?.token, 'tok-b1');
  assert.equal((await getGitHubCredentialsForAgent('y1'))?.token, 'tok-b2');
  assert.equal(await getGitHubCredentialsForAgent('z1'), null);
  assert.deepEqual(probes, ['tok-b1', 'tok-b2']);
});
