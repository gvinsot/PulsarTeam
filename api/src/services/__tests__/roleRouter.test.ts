// The Workflow Role Router is a decision model (provider 'decision', System One
// protocol), not a chat LLM. These tests pin: the request shape (task as state,
// one opaque criterion per board role), the mapping of the typed choice back to a
// role, and the fail-closed paths (unset, deleted, chat model, service error).

import test, { mock } from 'node:test';
import assert from 'node:assert/strict';

const CONFIGS: Record<string, any> = {
  decision: {
    id: 'decision',
    name: 'Router',
    provider: 'decision',
    model: 'd3-mini',
    endpoint: 'http://llamacpp-decision-service:8000',
  },
  chat: { id: 'chat', name: 'Chat', provider: 'openai', model: 'gpt', endpoint: '' },
};
let routerId = 'decision';

mock.module('../database.js', {
  namedExports: { getLlmConfig: async (id: string) => CONFIGS[id] || null },
});
mock.module('../configManager.js', {
  namedExports: { getSettings: async () => ({ roleRouterLlmConfigId: routerId }) },
});

const { resolveAutoRole } = await import('../workflow/roleRouter.js');

const agentManager = {
  agents: new Map<string, any>([
    [
      'a1',
      { id: 'a1', name: 'Dev', role: 'developer', boardId: 'b1', instructions: 'Writes code' },
    ],
    ['a2', { id: 'a2', name: 'QA', role: 'tester', boardId: 'b1' }],
    ['a3', { id: 'a3', name: 'Off', role: 'designer', boardId: 'b1', enabled: false }],
    ['a4', { id: 'a4', name: 'Other', role: 'writer', boardId: 'b2' }],
  ]),
};
const task = {
  id: 't1',
  boardId: 'b1',
  title: 'Flaky test',
  text: 'The login test fails one run in three',
  taskType: 'bug',
  priority: 'high',
};
const reply = (choice: string, probabilities: Record<string, number>) =>
  Response.json({
    answers: { route: { type: 'choice', choice, confidence: 0.9, probabilities } },
  });

test('routes through the decision model with the task as state and one criterion per board role', async t => {
  routerId = 'decision';
  const calls: Array<{ url: string; body: any }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options?: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(options?.body)) });
    return reply('route_1', { route_0: 0.1, route_1: 0.9 });
  });
  const role = await resolveAutoRole(task, { agentManager, ownerId: null });
  assert.equal(role, 'tester');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://llamacpp-decision-service:8000/v1/systemone');
  const body = calls[0].body;
  assert.equal(body.model, 'd3-mini');
  assert.deepEqual(body.state, {
    title: 'Flaky test',
    description: 'The login test fails one run in three',
    taskType: 'bug',
    priority: 'high',
  });
  // Disabled agents and other boards' roles are never offered.
  assert.deepEqual(body.questions.route.criteria, {
    route_0: 'Agent role "developer": Writes code',
    route_1: 'Agent role "tester"',
  });
  assert.equal(body.messages, undefined);
});

test('external task titles are not sent to the router', async t => {
  routerId = 'decision';
  let sent: any;
  t.mock.method(globalThis, 'fetch', async (_url: string, options?: RequestInit) => {
    sent = JSON.parse(String(options?.body));
    return reply('route_0', { route_0: 0.8, route_1: 0.2 });
  });
  await resolveAutoRole({ ...task, trustLevel: 'approved' }, { agentManager, ownerId: null });
  assert.equal(sent.state.title, '');
});

test('a single available role is used without calling the model', async t => {
  routerId = '';
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('should not be called');
  });
  const solo = { agents: new Map([['a1', agentManager.agents.get('a1')]]) };
  assert.equal(await resolveAutoRole(task, { agentManager: solo, ownerId: null }), 'developer');
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('fails closed when unset, deleted, not a decision model, or the service errors', async t => {
  const fetchMock = t.mock.method(
    globalThis,
    'fetch',
    async () => new Response('x', { status: 500 })
  );
  for (const [id, pattern] of [
    ['', /no "Workflow Role Router" decision model is configured/],
    ['missing', /no longer exists/],
    ['chat', /is not a decision model/],
    ['decision', /Decision service returned HTTP 500/],
  ] as const) {
    routerId = id;
    await assert.rejects(resolveAutoRole(task, { agentManager, ownerId: null }), pattern);
  }
  assert.equal(fetchMock.mock.callCount(), 1);
});
