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

test('direct lazy mcp_call executes once with board auth and remembers the assigned skill', async () => {
  const { prompt, call, calls } = await setup();
  const before = splitPromptCacheBoundary(await prompt());
  const result = await call({ key: 'x' });
  assert.equal(result.success, true);
  assert.equal(result.result, 'record found');
  assert.match(result.skillContext, /Reference instructions/);
  assert.match(toolResultContent(result, Infinity), /CATALOG\.lookup/);
  const after = splitPromptCacheBoundary(await prompt());
  assert.equal(
    after.content.slice(0, after.cachePrefixLength),
    before.content.slice(0, before.cachePrefixLength)
  );
  assert.match(after.content.slice(after.cachePrefixLength), /loaded earlier, reload if needed/);
  assert.deepEqual(calls, [
    { server: 'CATALOG', name: 'lookup', args: { key: 'x' }, auth: board.mcp_auth },
  ]);
  assert.match(await prompt(), /reference .*loaded earlier, reload if needed/);
});

test('a failed direct call carries signatures for a single corrected retry', async () => {
  const { call, calls } = await setup();
  const failed = await call({});
  assert.equal(failed.success, false);
  assert.match(failed.error, /Missing key/);
  assert.match(failed.error, /CATALOG\.lookup.*key/);
  assert.equal((await call({ key: 'x' })).success, true);
  assert.equal(calls.length, 2);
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
  assert.match(await prompt(), /reference .*loaded earlier, reload if needed/);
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
  assert.match(await prompt(), /reference .*loaded earlier, reload if needed/);
  assert.match((await run('load_skill', { id: 'reference' })).result, /CATALOG\.lookup/);
  agent.loadedSkills = { taskId: 'old-task', ids: ['reference'] };
  assert.doesNotMatch(await prompt(), /loaded earlier/);
});

test('discovery errors cannot prevent the actual call', async () => {
  const { manager, call, calls, prompt } = await setup();
  const discover = manager.mcpManager.getToolsForAgent;
  manager.mcpManager.getToolsForAgent = async () => {
    throw new Error('Unavailable inventory');
  };
  assert.equal((await call({ key: 'x' })).result, 'record found');
  assert.equal(calls.length, 1);
  manager.mcpManager.getToolsForAgent = discover;
  assert.doesNotMatch(await prompt(), /loaded earlier/);
  const retry = await call({});
  assert.match(retry.error, /CATALOG\.lookup/);
  assert.equal(calls.length, 2);
});

test('a thrown MCP error also carries signatures and never triggers an automated replay', async () => {
  const { manager, call } = await setup();
  const dispatch = mock.fn(async () => {
    throw new Error('Invalid arguments');
  });
  manager.mcpManager.callToolByNameForAgent = dispatch;
  const result = await call({});
  assert.equal(result.success, false);
  assert.match(result.error, /Invalid arguments[\s\S]*CATALOG\.lookup/);
  assert.equal(dispatch.mock.callCount(), 1);
});

test('auto-loading a multi-server skill includes all its bindings exactly once', async () => {
  const { plugins, call, discoveries, calls } = await setup();
  const plugin = plugins.get('reference');
  assert.ok(plugin);
  plugin.mcpServerIds = ['archive', 'catalog', 'archive'];
  const first = await call({ key: 'a' });
  assert.match(first.skillContext, /CATALOG\.lookup[\s\S]*ARCHIVE\.lookup/);
  assert.doesNotMatch(first.skillContext, /PRIVATE\.lookup|RULES\.lookup/);
  await call({ key: 'b' });
  assert.deepEqual(discoveries, [['catalog', 'archive']]);
  assert.equal(calls.length, 2);
});

test('an unavailable notice does not suppress recovery once the server reconnects', async () => {
  const { manager, call, calls, prompt } = await setup();
  const discover = manager.mcpManager.getToolsForAgent;
  manager.mcpManager.getToolsForAgent = async () => ({
    tools: [],
    unavailable: [
      { serverId: 'catalog', serverName: 'CATALOG', status: 'disconnected', reason: 'offline' },
    ],
  });
  const first = await call({});
  assert.match(first.error, /offline/);
  manager.mcpManager.getToolsForAgent = discover;
  assert.doesNotMatch(await prompt(), /loaded earlier/);
  const next = await call({ key: 'x' });
  assert.match(next.skillContext, /CATALOG\.lookup/);
  assert.match(await prompt(), /loaded earlier/);
  assert.equal(calls.length, 2);
});
