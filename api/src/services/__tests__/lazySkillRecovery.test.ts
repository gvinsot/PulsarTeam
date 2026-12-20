import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

const board = {
  plugins: ['reference'],
  skillLoading: 'lazy',
  mcp_auth: { catalog: { apiKey: 'board-key' } },
};
const db = await import('../database.js');
mock.module('../database.js', {
  namedExports: { ...db, getBoardById: async () => board },
});
const providers = await import('../llmProviders.js');
mock.module('../llmProviders.js', {
  namedExports: {
    ...providers,
    createProvider: () => ({ chat: async () => ({ content: 'Summary' }) }),
  },
});
const { AgentManager } = await import('../agentManager.js');
const { splitPromptCacheBoundary } = await import('../promptCache.js');
const { toolResultContent } = await import('../agentManager/nativeToolHistory.js');

async function setup(skillLoading: 'eager' | 'lazy' | null = null) {
  const plugins = new Map([
    [
      'reference',
      {
        id: 'reference',
        name: 'Reference',
        description: 'Look up records',
        instructions: 'Reference instructions',
        mcpServerIds: ['catalog'],
        pinned: false,
      },
    ],
    [
      'always',
      {
        id: 'always',
        name: 'Always',
        description: 'Rules',
        instructions: 'Full pinned rules',
        mcpServerIds: ['rules'],
        pinned: true,
      },
    ],
  ]);
  const discoveries: string[][] = [];
  const calls: unknown[] = [];
  const mcps = {
    servers: new Map(
      ['catalog', 'rules', 'private'].map(id => [id, { id, name: id.toUpperCase() }])
    ),
    async getToolsForAgent(ids: string[]) {
      discoveries.push(ids);
      return {
        tools: ids.map(id => ({
          serverId: id,
          serverName: id.toUpperCase(),
          name: 'lookup',
          inputSchema: { properties: { key: { type: 'string' } }, required: ['key'] },
        })),
        unavailable: [],
      };
    },
    async callToolByNameForAgent(
      server: string,
      name: string,
      args: { key?: string },
      _id: string,
      auth: unknown
    ) {
      calls.push({ server, name, args, auth });
      if (!args.key) return { success: false, error: 'Missing key' };
      return { success: true, result: 'record found' };
    },
  };
  const manager = new AgentManager(
    { emit() {}, to: () => ({ emit() {} }) },
    { getById: (id: string) => plugins.get(id) },
    null,
    mcps
  );
  const { id } = await manager.create({
    name: 'Research',
    boardId: 'b',
    skills: ['always'],
    skillLoading,
  });
  const agent = manager.agents.get(id);
  assert.ok(agent);
  const prompt = () => manager._buildSystemPrompt(agent, id, 0);
  const run = async (name: string, args: Record<string, unknown>) =>
    (await manager._processToolCalls(id, [{ id: 'call', name, arguments: args }], null))[0];
  const call = (args: Record<string, string>, server = 'CATALOG') =>
    run('mcp_call', { server, tool: 'lookup', arguments: args });
  return { manager, agent, prompt, run, call, calls, discoveries, plugins };
}

test('board lazy mode defers only unpinned plugins, and an explicit agent override wins', async () => {
  const lazy = await setup();
  const prompt = await lazy.prompt();
  assert.match(prompt, /Full pinned rules/);
  assert.match(prompt, /RULES\.lookup/);
  assert.match(prompt, /reference/);
  assert.doesNotMatch(prompt, /Reference instructions|CATALOG\.lookup/);
  assert.deepEqual(lazy.discoveries, [['rules']]);
  const cli = await lazy.manager.buildRunnerInstructions(lazy.agent.id);
  assert.match(cli, /Full pinned rules/);
  assert.match(cli, /load_skill/);
  assert.doesNotMatch(cli, /Reference instructions|CATALOG\.lookup/);
  const eager = await setup('eager');
  assert.match(await eager.prompt(), /Reference instructions[\s\S]*CATALOG\.lookup/);
});

test('a direct call to an unloaded skill delivers its rules instead of running', async () => {
  const { prompt, call, calls } = await setup();
  const before = splitPromptCacheBoundary(await prompt());
  const gated = await call({ key: 'x' });
  assert.equal(gated.success, false);
  assert.match(gated.error, /was NOT executed/);
  assert.match(gated.error, /Reference instructions/);
  assert.match(toolResultContent(gated, Infinity), /CATALOG\.lookup/);
  assert.deepEqual(calls, [], 'consent rules come before the first action');
  const after = splitPromptCacheBoundary(await prompt());
  assert.equal(
    after.content.slice(0, after.cachePrefixLength),
    before.content.slice(0, before.cachePrefixLength)
  );
  assert.match(
    after.content.slice(after.cachePrefixLength),
    /Skills already loaded in this task: reference \(reload with load_skill/
  );
  const repeated = await call({ key: 'x' });
  assert.equal(repeated.success, true);
  assert.equal(repeated.result, 'record found');
  assert.deepEqual(calls, [
    { server: 'CATALOG', name: 'lookup', args: { key: 'x' }, auth: board.mcp_auth },
  ]);
});

test('a skill loaded with load_skill runs its first call directly', async () => {
  const { run, call, calls } = await setup();
  assert.equal((await run('load_skill', { id: 'reference' })).success, true);
  assert.equal((await call({ key: 'x' })).result, 'record found');
  assert.equal(calls.length, 1);
});

test('recovery cannot discover or call an unassigned server', async () => {
  const { call, discoveries, calls } = await setup();
  assert.equal((await call({}, 'PRIVATE')).success, false);
  assert.deepEqual(calls, []);
  assert.deepEqual(discoveries, []);
});

test('loaded skill remains visible when compaction discards its native tool trace', async () => {
  const { manager, agent, prompt, run } = await setup();
  await prompt();
  const result = await run('load_skill', { id: 'reference' });
  assert.equal(result.success, true);
  assert.match(result.result, /Reference instructions/);
  agent.conversationHistory = [
    { role: 'assistant', content: '', nativeToolTrace: [{ name: 'load_skill', result }] },
    { role: 'user', content: 'Continue' },
  ];
  await manager._compactHistory(agent, 1);
  assert.deepEqual(agent.conversationHistory, [{ role: 'user', content: 'Continue' }]);
  assert.match(await prompt(), /Skills already loaded in this task: reference /);
});

test('a summary drops the trace but leaves the catalogue reloadable for the same task only', async () => {
  const { manager, agent, prompt, run } = await setup();
  const result = await run('load_skill', { id: 'reference' });
  assert.equal(result.success, true);
  agent.conversationHistory = [
    { role: 'assistant', content: '', nativeToolTrace: [{ name: 'load_skill', result }] },
    ...Array.from({ length: 5 }, () => ({ role: 'user', content: 'Continue' })),
  ];
  await manager._compactHistory(agent, 1);
  assert.match(JSON.stringify(agent.conversationHistory), /compaction-summary/);
  assert.doesNotMatch(JSON.stringify(agent.conversationHistory), /Reference instructions/);
  assert.match(await prompt(), /Skills already loaded in this task: reference /);
  assert.match((await run('load_skill', { id: 'reference' })).result, /CATALOG\.lookup/);
  agent.loadedSkills = { taskId: 'old-task', ids: ['reference'] };
  assert.doesNotMatch(await prompt(), /already loaded/);
});

test('a failed discovery still delivers the rules and never blocks the server for good', async () => {
  const { manager, call, calls } = await setup();
  manager.mcpManager.getToolsForAgent = async () => {
    throw new Error('Unavailable inventory');
  };
  const gated = await call({ key: 'x' });
  assert.match(gated.error, /Reference instructions/);
  assert.equal(calls.length, 0);
  assert.equal((await call({ key: 'x' })).result, 'record found');
  assert.equal(calls.length, 1);
});

test('a thrown MCP error is reported once and never replayed', async () => {
  const { manager, run, call } = await setup();
  await run('load_skill', { id: 'reference' });
  const dispatch = mock.fn(async () => {
    throw new Error('Invalid arguments');
  });
  manager.mcpManager.callToolByNameForAgent = dispatch;
  const result = await call({});
  assert.equal(result.success, false);
  assert.match(result.error, /Invalid arguments/);
  assert.equal(dispatch.mock.callCount(), 1);
});

test('the gate includes all bindings of a multi-server skill exactly once', async () => {
  const { plugins, call, discoveries, calls } = await setup();
  const plugin = plugins.get('reference');
  assert.ok(plugin);
  plugin.mcpServerIds = ['archive', 'catalog', 'archive'];
  const first = await call({ key: 'a' });
  assert.match(first.error, /CATALOG\.lookup[\s\S]*ARCHIVE\.lookup/);
  assert.doesNotMatch(first.error, /PRIVATE\.lookup|RULES\.lookup/);
  await call({ key: 'b' });
  assert.deepEqual(discoveries, [['catalog', 'archive']], 'delivered once, not rediscovered');
  assert.equal(calls.length, 1);
});

test('an offline server notice comes with the rules, the next call goes through', async () => {
  const { manager, call, calls } = await setup();
  manager.mcpManager.getToolsForAgent = async () => ({
    tools: [],
    unavailable: [
      { serverId: 'catalog', serverName: 'CATALOG', status: 'disconnected', reason: 'offline' },
    ],
  });
  const first = await call({});
  assert.match(first.error, /offline/);
  assert.match(first.error, /Reference instructions/);
  assert.equal((await call({ key: 'x' })).result, 'record found');
  assert.equal(calls.length, 1);
});
