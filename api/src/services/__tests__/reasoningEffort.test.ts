import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { reasoningEffortSchema, resolveReasoningEffort } from '../../schemas/reasoningEffort.js';
import { createAgentSchema, updateAgentSchema } from '../../schemas/agents.js';
import { taskPlacementSchema, updateTaskSchema } from '../../schemas/tasks.js';
import { createRouteHarness, harnessUser } from './helpers/routeHarness.js';
import type { LlmConfig } from '../database/llmConfigs.js';
import { OpenAIProvider, ClaudeProvider, VLLMProvider } from '../llmProviders.js';

const realDb = await import('../database.js');
const configs = new Map<string, LlmConfig>();
let claimedTask: { reasoningEffort: string } | null = null;
mock.module('../database.js', {
  namedExports: {
    ...realDb,
    getTaskByActionRunningAgent: async () => claimedTask,
    getActiveTaskForExecutor: async () => null,
    getLlmConfig: async (id: string) => configs.get(id),
    saveLlmConfig: async (config: LlmConfig) => {
      configs.set(config.id, config);
    },
    getAllLlmConfigs: async () => [...configs.values()],
  },
});
const { AgentManager } = await import('../agentManager/index.js');
const { llmConfigRoutes } = await import('../../routes/llmConfigs.js');

function manager() {
  return new AgentManager(null, null, null);
}

test('effort validates at every write surface and null explicitly restores inheritance', () => {
  const schemas = [updateAgentSchema, taskPlacementSchema, updateTaskSchema];
  for (const schema of schemas) {
    for (const effort of [...reasoningEffortSchema.options, null]) {
      assert.equal(schema.safeParse({ reasoningEffort: effort }).success, true);
    }
    assert.equal(schema.safeParse({}).success, true);
    for (const effort of ['', 'extreme', 3, {}, ['high']]) {
      assert.equal(schema.safeParse({ reasoningEffort: effort }).success, false);
    }
  }
  assert.equal(
    createAgentSchema.safeParse({
      name: 'agent',
      boardId: '00000000-0000-4000-8000-000000000001',
      reasoningEffort: 'high',
    }).success,
    true
  );
});

test('task overrides agent overrides catalog without leaking into the next task', () => {
  const mgr = manager();
  mgr.llmConfigs.set('llm', { model: 'gpt-test', reasoningEffort: 'medium' });
  const agent = {
    id: 'a',
    name: 'test',
    project: null,
    llmConfigId: 'llm',
    reasoningEffort: 'low' as const,
  };
  const resolved = mgr.resolveLlmConfig(agent);
  assert.equal(resolved.reasoningEffort, 'low');
  assert.equal(resolveReasoningEffort('high', resolved.reasoningEffort), 'high');
  assert.equal(resolveReasoningEffort('none', resolved.reasoningEffort), 'none');
  assert.equal(mgr.resolveLlmConfig(agent).reasoningEffort, 'low');
  assert.equal(mgr.resolveLlmConfig({ ...agent, reasoningEffort: null }).reasoningEffort, 'medium');
  assert.equal(
    mgr.resolveLlmConfig({ id: 'a', name: 'test', project: null, reasoningEffort: 'xhigh' })
      .reasoningEffort,
    'xhigh'
  );
  assert.equal(
    mgr.resolveLlmConfig({ id: 'a', name: 'test', project: null }).reasoningEffort,
    null
  );
  assert.equal(resolveReasoningEffort(null, undefined, 'legacy-invalid'), null);
});

test('LLM config HTTP CRUD preserves, changes, and clears effort, rejecting invalid input', async () => {
  const mgr = manager();
  const routes = llmConfigRoutes(mgr);
  const admin = createRouteHarness(routes, harnessUser({ role: 'admin' }));
  const created = await admin.post('/', {
    name: 'test',
    provider: 'openai',
    model: 'gpt-test',
    reasoningEffort: 'high',
  });
  assert.equal(created.status, 201);
  const config = (await created.json()) as LlmConfig;
  assert.equal(config.reasoningEffort, 'high');
  assert.equal(configs.get(config.id)?.reasoningEffort, 'high');
  await admin.put(`/${config.id}`, { name: 'renamed' });
  assert.equal(configs.get(config.id)?.reasoningEffort, 'high');
  await admin.put(`/${config.id}`, { reasoningEffort: 'low' });
  assert.equal(configs.get(config.id)?.reasoningEffort, 'low');
  await admin.put(`/${config.id}`, { reasoningEffort: null });
  assert.equal(configs.get(config.id)?.reasoningEffort, null);
  assert.equal((await admin.put(`/${config.id}`, { reasoningEffort: 'bogus' })).status, 400);
  assert.equal(
    (await createRouteHarness(routes).put(`/${config.id}`, { reasoningEffort: 'max' })).status,
    403
  );
});

test('LLM config HTTP CRUD preserves, changes, and clears maxToolRounds, rejecting invalid input', async () => {
  const admin = createRouteHarness(llmConfigRoutes(manager()), harnessUser({ role: 'admin' }));
  const created = await admin.post('/', {
    name: 'test',
    provider: 'openai',
    model: 'gpt-test',
    maxToolRounds: 80,
  });
  assert.equal(created.status, 201);
  const { id } = (await created.json()) as LlmConfig;
  await admin.put(`/${id}`, { name: 'renamed' });
  assert.equal(configs.get(id)?.maxToolRounds, 80);
  for (const invalid of [4, 201, 10.5, '60']) {
    assert.equal((await admin.put(`/${id}`, { maxToolRounds: invalid })).status, 400);
  }
  assert.equal(configs.get(id)?.maxToolRounds, 80);
  await admin.put(`/${id}`, { maxToolRounds: null });
  assert.equal(configs.get(id)?.maxToolRounds, null);
});

test('provider requests transmit effort in their protocol and omit it when inherited', async t => {
  for (const provider of [
    new OpenAIProvider('test', 'gpt-5'),
    new ClaudeProvider('test', 'claude-test'),
    new VLLMProvider('http://localhost:8000', 'model', 'test'),
  ]) {
    const requests: Record<string, unknown>[] = [];
    const create = async (params: Record<string, unknown>) => {
      requests.push(params);
      return {
        choices: [{ message: { content: 'ok' } }],
        content: [{ type: 'text', text: 'ok' }],
        usage: {},
      };
    };
    if (provider instanceof ClaudeProvider) {
      t.mock.method(provider.client.messages, 'create', create);
    } else {
      t.mock.method(provider.client.chat.completions, 'create', create);
    }
    const messages = [{ role: 'user', content: 'test' }];
    if (provider instanceof OpenAIProvider) {
      await provider._chatCompletion(messages, { reasoningEffort: 'high' });
      await provider._chatCompletion(messages, {});
    } else {
      await provider.chat(messages, { reasoningEffort: 'high' });
      await provider.chat(messages, {});
    }
    const key = provider instanceof ClaudeProvider ? 'output_config' : 'reasoning_effort';
    assert.deepEqual(
      requests[0][key],
      provider instanceof ClaudeProvider ? { effort: 'high' } : 'high'
    );
    assert.equal(key in requests[1], false);
  }
  const provider = new OpenAIProvider('test', 'gpt-5');
  let captured: Record<string, unknown> = {};
  t.mock.method(provider.client.responses, 'create', async (params: Record<string, unknown>) => {
    captured = params;
    return { output_text: 'ok', usage: {} };
  });
  await provider._responsesChat([{ role: 'user', content: 'test' }], { reasoningEffort: 'xhigh' });
  assert.deepEqual(captured.reasoning, { effort: 'xhigh' });
});

test('runner header carries effort without a pinned model and clears it on inheritance', async t => {
  const headers: Array<string | null> = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    headers.push(new Headers(init?.headers).get('X-LLM-Config'));
    return Response.json({ choices: [{ message: { content: 'ok' } }], usage: {} });
  });
  for (const config of [{ reasoningEffort: 'high' }, null]) {
    const provider = new VLLMProvider('http://runner:8000', '', 'test', 'a', null, null, config);
    await provider.chat([{ role: 'user', content: 'test' }]);
  }
  assert.deepEqual(JSON.parse(headers[0] || '{}'), { reasoningEffort: 'high' });
  assert.equal(headers[1], 'null');
});

test('terminal startup resolves catalog, agent, and claimed task effort without pinning a model', async () => {
  const { buildRunnerContext } = await import('../../routes/terminal.js');
  configs.set('terminal-llm', { id: 'terminal-llm', reasoningEffort: 'medium' });
  const agent = { id: 'a', llmConfigId: 'terminal-llm' };
  assert.equal((await buildRunnerContext(agent)).llmConfig.reasoningEffort, 'medium');
  assert.equal(
    (await buildRunnerContext({ ...agent, reasoningEffort: 'low' })).llmConfig.reasoningEffort,
    'low'
  );
  claimedTask = { reasoningEffort: 'xhigh' };
  try {
    const context = await buildRunnerContext({ id: 'a', reasoningEffort: 'low' });
    assert.deepEqual(context.llmConfig, { reasoningEffort: 'xhigh' });
  } finally {
    claimedTask = null;
  }
  assert.equal((await buildRunnerContext({ id: 'a' })).llmConfig, null);
});
