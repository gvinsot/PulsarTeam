import { asAgent, asManager } from './helpers/fakeManager.js';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { updateAgentSchema } from '../../schemas/agents.js';
import { NATIVE_TOOL_DEFINITIONS, toExecutionToolCall } from '../nativeTools.js';

const realDb = await import('../database.js');
const board = {
  plugins: ['mail', 'files'],
  mcp_auth: { mail: { apiKey: 'board-key' }, files: { apiKey: 'fallback' } },
};
let taskId: string | null = null;
mock.module('../database.js', {
  namedExports: {
    ...realDb,
    getBoardById: async (id: string) => (id === 'board' ? board : null),
    getTasksByAgent: async () => [],
    getActiveTaskForExecutor: async () => taskId && { id: taskId },
    getTaskByActionRunningAgent: async () => null,
  },
});
const { chatMethods } = await import('../agentManager/chat.js');
const { HANDLERS } = await import('../agentManager/tools/handlers.js');
const { PROMPT_CACHE_BOUNDARY } = await import('../promptCache.js');

function setup(mode: 'lazy' | 'eager' | undefined) {
  const agent = {
    id: 'a',
    name: 'Agent',
    boardId: 'board',
    skills: ['files', 'notes'],
    skillLoading: mode,
    pinnedSkills: [] as string[],
    mcpServers: ['files'],
    pluginMcpServers: ['files'],
    mcpAuth: { files: { apiKey: 'override' } },
    ragDocuments: [],
    conversationHistory: [],
    loadedSkills: undefined as { taskId: string | null; ids: string[] } | undefined,
  };
  const discover = mock.fn(async (ids: string[], _agent: string, _auth: unknown) => ({
    tools: ids.map(id => ({
      serverId: id,
      serverName: id,
      name: 'read',
      description: 'Read an item',
      inputSchema: { properties: { key: { type: 'string' } }, required: ['key'] },
    })),
    unavailable: [],
  }));
  const dispatch = mock.fn(async (..._args: unknown[]) => ({ success: true, result: 'ok' }));
  const mgr = {
    agents: new Map([[agent.id, agent]]),
    _emit() {},
    skillManager: {
      getById: (id: string) =>
        id === 'missing'
          ? null
          : {
              id,
              name: id,
              instructions: 'Full instructions for ' + id,
              description: id === 'notes' ? '' : 'Manage\n' + id + ' ' + 'x'.repeat(150),
              mcpServerIds: id === 'notes' ? [] : [id],
            },
    },
    mcpManager: {
      servers: new Map([['mail', { id: 'mail', name: 'mail' }]]),
      getToolsForAgent: discover,
      callToolByNameForAgent: dispatch,
    },
  };
  const invoke = (name: string, args: Record<string, unknown>) =>
    HANDLERS[name]({
      agent: asAgent(agent),
      agentId: agent.id,
      mgr,
      call: toExecutionToolCall({ name, id: 'call', arguments: args }),
      dedup: {},
      depth: 0,
      streamCallback: null,
    });
  return {
    agent,
    discover,
    dispatch,
    invoke,
    prompt: () => chatMethods._buildSystemPrompt.call(asManager(mgr), asAgent(agent), agent.id, 0),
    runner: () => chatMethods.buildRunnerInstructions.call(asManager(mgr), agent.id),
  };
}

test('agent settings and native schema accept the loading mode, pins and skill id', () => {
  const settings = { skillLoading: 'lazy', pinnedSkills: ['files'] };
  assert.deepEqual(updateAgentSchema.parse(settings), settings);
  assert.equal(updateAgentSchema.safeParse({ skillLoading: 'invalid' }).success, false);
  const tool = NATIVE_TOOL_DEFINITIONS.find(t => t.function.name === 'load_skill');
  assert.deepEqual(tool?.function.parameters.required, ['id']);
});

test('lazy is the default, eager still injects all plugins and MCP signatures', async () => {
  const implicit = await setup(undefined).prompt();
  assert.equal(implicit, await setup('lazy').prompt());
  assert.match(implicit, /--- Available Skills ---/);
  const eager = await setup('eager').prompt();
  assert.match(eager, /--- Active Plugins ---/);
  assert.match(eager, /Full instructions for mail/);
  assert.match(eager, /files\.read\(/);
  assert.doesNotMatch(eager, /Available Skills|load_skill/);
});

test('the catalogue is stable and loaded skills go to a separate per-turn hint', async () => {
  const { agent, prompt, runner } = setup('lazy');
  const { skillPrompt } = await import('../agentManager/skillLoading.js');
  const catalogue = {
    getById: (id: string) => ({
      id,
      name: id,
      description: `About ${id}`,
      userConfig: {},
      mcps: [],
      mcpServerIds: [],
    }),
  };
  const fresh = await skillPrompt(agent, catalogue);
  assert.equal(fresh.loadedHint, '');
  agent.loadedSkills = { taskId: null, ids: ['mail', 'notes', 'unassigned'] };
  const loaded = await skillPrompt(agent, catalogue);
  assert.equal(loaded.catalogue, fresh.catalogue, 'loads never change the catalogue');
  assert.deepEqual(loaded.catalogueItems, fresh.catalogueItems);
  assert.equal(
    loaded.loadedHint,
    '\n\nSkills already loaded in this task: notes, mail (reload with load_skill if needed).'
  );
  const text = await prompt();
  const boundary = text.indexOf(PROMPT_CACHE_BOUNDARY);
  assert.ok(text.indexOf('--- Available Skills ---') < boundary, 'catalogue is cached');
  assert.ok(text.indexOf('Skills already loaded') > boundary, 'hint is per turn');
  assert.match(await runner(), /--- Available Skills ---[\s\S]*Skills already loaded/);
});

test('lazy chat and CLI avoid discovery and list each assigned skill once on a short line', async () => {
  const { prompt, runner, discover } = setup('lazy');
  for (const text of [await prompt(), await runner()]) {
    assert.match(
      text,
      /--- Available Skills ---\nCall load_skill\(id\) before using a skill's tools/
    );
    assert.equal(text.match(/^- files — /gm)?.length, 1);
    assert.match(text, /^- mail — Manage mail .{1,90}…$/m);
    assert.match(text, /^- notes — notes$/m);
    assert.doesNotMatch(text, /Active Plugins|MCP Tools|Full instructions|\.read\(/);
  }
  assert.equal(discover.mock.callCount(), 0);
});

test('pins retain their instructions and tools, independent MCP servers remain visible', async () => {
  const { agent, prompt, discover } = setup('lazy');
  agent.pinnedSkills = ['mail', 'unassigned'];
  agent.mcpServers.push('direct');
  const text = await prompt();
  assert.match(text, /Full instructions for mail/);
  assert.match(text, /mail\.read\(/);
  assert.match(text, /direct\.read\(/);
  assert.doesNotMatch(text, /unassigned|files\.read|Full instructions for files/);
  assert.deepEqual(discover.mock.calls[0].arguments[0], ['mail', 'direct']);
});

test('load_skill discovers only the requested board plugin, then mcp_call uses the same auth', async () => {
  const { agent, invoke, discover, dispatch, prompt } = setup('lazy');
  const auth = { ...board.mcp_auth, ...agent.mcpAuth };
  const loaded = await invoke('load_skill', { id: 'mail' });
  assert.equal(loaded.success, true);
  assert.match(loaded.result, /Full instructions for mail/);
  assert.ok(loaded.result.includes('mail.read({"key":"<string, required>"}) - Read an item'));
  assert.doesNotMatch(loaded.result, /board-key|override|files\.read/);
  assert.deepEqual(discover.mock.calls[0].arguments, [['mail'], 'a', auth]);
  const args = { server: 'mail', tool: 'read', arguments: { key: '123' } };
  assert.equal((await invoke('mcp_call', args)).result, 'ok');
  assert.deepEqual(dispatch.mock.calls[0].arguments, [
    'mail',
    'read',
    args.arguments,
    'a',
    auth,
    'board',
  ]);
  await invoke('load_skill', { id: 'mail' });
  assert.deepEqual(agent.loadedSkills, { taskId: null, ids: ['mail'] });
  assert.doesNotMatch(await prompt(), /Full instructions|mail\.read/);
  taskId = 'new-task';
  try {
    assert.match(
      (await invoke('load_skill', { id: 'notes' })).result,
      /Full instructions for notes/
    );
    assert.deepEqual(agent.loadedSkills, { taskId: 'new-task', ids: ['notes'] });
    assert.equal(discover.mock.callCount(), 2);
  } finally {
    taskId = null;
  }
});

test('pins, old loads, missing definitions and another board cannot grant access', async () => {
  const { agent, invoke, discover } = setup('lazy');
  agent.skills.push('missing');
  agent.pinnedSkills = ['private'];
  agent.loadedSkills = { taskId: null, ids: ['mail'] };
  agent.boardId = 'different-board';
  for (const id of ['private', 'mail', 'missing', '']) {
    const response = await invoke('load_skill', { id });
    assert.equal(response.success, false);
    assert.equal(response.result, undefined);
  }
  assert.equal(discover.mock.callCount(), 0);
});

test('a direct call to an unloaded skill returns its rules first, then runs normally', async () => {
  const { agent, invoke, dispatch, discover, prompt } = setup('lazy');
  const args = { server: 'mail', tool: 'read', arguments: { key: '123' } };
  taskId = 'active';
  try {
    const first = await invoke('mcp_call', args);
    assert.equal(first.success, false);
    assert.match(first.error, /NOT executed[\s\S]*Full instructions for mail[\s\S]*mail\.read\(/);
    assert.doesNotMatch(first.error, /board-key|files\.read/);
    assert.equal(dispatch.mock.callCount(), 0);
    assert.deepEqual(agent.loadedSkills, { taskId: 'active', ids: ['mail'] });
    assert.match(await prompt(), /^Skills already loaded in this task: mail \(reload/m);
    assert.match(await prompt(), /^- mail — [^\n(]*$/m, 'the catalogue line itself is unchanged');
    dispatch.mock.mockImplementationOnce(async () => ({ success: false, result: 'Unknown key' }));
    const failed = await invoke('mcp_call', args);
    assert.equal(failed.success, false);
    assert.match(failed.result, /Unknown key/);
    assert.equal((await invoke('mcp_call', { ...args, arguments: { key: '456' } })).success, true);
    assert.equal(dispatch.mock.callCount(), 2);
    assert.equal(discover.mock.callCount(), 1);
    taskId = 'next';
    assert.doesNotMatch(await prompt(), /already loaded/);
  } finally {
    taskId = null;
  }
});
