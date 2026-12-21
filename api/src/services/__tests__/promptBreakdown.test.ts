// System prompt size accounting (agentManager/promptBreakdown.ts) and the
// Prompt Inspector MCP that shows it to an agent (services/promptInspectorMcp.ts).
// Acceptance: an agent sees the token split per section / plugin / MCP server.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { makeTaskDbFake } from './helpers/taskDbFake.js';
import { BUILTIN_SKILLS } from '../../data/skills.js';
import { ROOT_TREE_LIMIT } from '../execution/executionProvider.js';

const realDb = await import('../database.js');
const { exports: taskDb } = makeTaskDbFake();
const BOARD = { id: 'board-1', plugins: ['plugin-board'], mcp_auth: {} };
mock.module('../database.js', {
  namedExports: {
    ...realDb,
    ...taskDb,
    getBoardById: async (id: string) => (id === BOARD.id ? BOARD : null),
  },
});

const {
  PromptBuilder,
  estimateTokens,
  withExtraSection,
  recordPromptBreakdown,
  getLastPromptBreakdown,
  clearPromptBreakdowns,
  formatPromptBreakdown,
} = await import('../agentManager/promptBreakdown.js');
const { chatMethods } = await import('../agentManager/chat.js');
const { createPromptInspectorMcpServer } = await import('../promptInspectorMcp.js');
const { createPulsarGatewayMcpServer } = await import('../pulsarGatewayMcp.js');
const { splitPromptCacheBoundary } = await import('../promptCache.js');

// ── Unit: the builder ────────────────────────────────────────────────────────

test('PromptBuilder text is the exact concatenation and sections add up to the total', () => {
  const prompt = new PromptBuilder();
  prompt.add('identity', 'Identity', 'Hello');
  prompt.add('plugins', 'Plugins', '\n[A]:\naaaa\n', [{ name: 'A', chars: 10, tokens: 3 }]);
  prompt.add('empty', 'Empty', '');
  prompt.add('identity', 'Identity', ' again');
  assert.equal(prompt.text(), 'Hello\n[A]:\naaaa\n again');

  const breakdown = prompt.breakdown('a1', 'Agent', 'chat');
  assert.deepEqual(
    breakdown.sections.map(s => s.id),
    ['identity', 'plugins'],
    'repeated ids merge, empty text is skipped, order is first appearance'
  );
  assert.equal(breakdown.sections[0].chars, 'Hello again'.length);
  assert.equal(breakdown.totalChars, prompt.text().length);
  assert.equal(
    breakdown.sections.reduce((sum, s) => sum + s.chars, 0),
    breakdown.totalChars
  );
  assert.equal(breakdown.totalTokens, estimateTokens(breakdown.totalChars));
  assert.equal(estimateTokens(9), 3);
});

test('markCacheBoundary splits cached and per-turn sections without counting the marker', () => {
  const prompt = new PromptBuilder();
  prompt.add('identity', 'Identity', 'stable');
  prompt.markCacheBoundary('<|>');
  prompt.add('tasks', 'Tasks', 'per-turn');
  assert.equal(prompt.text(), 'stable<|>per-turn');
  const breakdown = prompt.breakdown('a', 'A', 'chat');
  assert.equal(breakdown.totalChars, 'stableper-turn'.length);
  assert.equal(breakdown.stableChars, 'stable'.length);
  assert.deepEqual(
    breakdown.sections.map(s => [s.id, s.cached]),
    [
      ['identity', true],
      ['tasks', false],
    ]
  );
  const withPlan = withExtraSection(breakdown, 'task_plan', 'Plan', 'xx');
  assert.equal(withPlan.sections.at(-1)?.cached, false);
  assert.match(formatPromptBreakdown(breakdown), /Cacheable prefix: 6 chars/);
  assert.match(formatPromptBreakdown(breakdown), /Identity \[identity\].*\(cached\)/);
  assert.match(formatPromptBreakdown(breakdown), /Tasks \[tasks\].*\(per turn\)/);
});

test('withExtraSection replaces the section and updates the totals', () => {
  const base = new PromptBuilder().add('identity', 'Identity', 'abcd').breakdown('a', 'A', 'chat');
  const once = withExtraSection(base, 'task_plan', 'Plan', '12345678');
  const twice = withExtraSection(once, 'task_plan', 'Plan', '12');
  assert.equal(once.totalChars, 12);
  assert.equal(twice.totalChars, 6, 'base + the latest plan only');
  assert.deepEqual(
    twice.sections.map(s => s.id),
    ['identity', 'task_plan']
  );
  assert.equal(withExtraSection(base, 'task_plan', 'Plan', ''), base);
});

test('the last breakdown is remembered per agent', () => {
  clearPromptBreakdowns();
  const b = new PromptBuilder().add('identity', 'Identity', 'x').breakdown('a1', 'A', 'runner');
  recordPromptBreakdown(b);
  assert.equal(getLastPromptBreakdown('a1'), b);
  assert.equal(getLastPromptBreakdown('missing'), null);
});

test('formatPromptBreakdown lists sections then items, largest first', () => {
  const prompt = new PromptBuilder();
  prompt.add('identity', 'Identity', 'x'.repeat(10));
  prompt.add('mcp_tools', 'MCP Tools', 'y'.repeat(90), [
    { name: 'Small', chars: 10, tokens: 3, detail: '1 tool' },
    { name: 'Big', chars: 80, tokens: 20, detail: '4 tools' },
  ]);
  const report = formatPromptBreakdown(prompt.breakdown('a', 'Agent', 'chat'));
  assert.match(report, /Total: 100 chars, ~25 tokens/);
  assert.ok(report.indexOf('MCP Tools [mcp_tools]') < report.indexOf('Identity [identity]'));
  assert.match(report, /MCP Tools \[mcp_tools\]: 90 chars, ~23 tokens, 90\.0%/);
  assert.ok(report.indexOf('- Big:') < report.indexOf('- Small:'));
  assert.match(report, /- Big: 80 chars, ~20 tokens, 80\.0% \(4 tools\)/);
});

// ── Integration: the real prompt builders ───────────────────────────────────

const PLUGINS: Record<string, any> = {
  'plugin-agent': {
    id: 'plugin-agent',
    name: 'Agent Plugin',
    instructions: 'A'.repeat(400),
    mcpServerIds: ['mcp-one'],
  },
  'plugin-board': {
    id: 'plugin-board',
    name: 'Board Plugin',
    instructions: 'B'.repeat(1200),
    mcpServerIds: ['mcp-two'],
  },
};

const TOOLS = [
  { serverId: 'mcp-one', serverName: 'One', name: 'ping', description: 'Ping.', inputSchema: {} },
  {
    serverId: 'mcp-two',
    serverName: 'Two',
    name: 'search',
    description: 'Search things.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
  },
  { serverId: 'mcp-two', serverName: 'Two', name: 'read', description: 'Read.', inputSchema: {} },
];

function makeManager(runner: string) {
  const agent: any = {
    id: `agent-${runner}`,
    name: 'Measured',
    role: 'developer',
    instructions: 'Do good work.',
    runner,
    boardId: BOARD.id,
    skills: ['plugin-agent'],
    // Measures the full plugin + MCP sections; lazy (the default) has its own test.
    skillLoading: 'eager',
    ragDocuments: [{ id: 'd1', name: 'Guide', type: 'text', content: 'G'.repeat(300) }],
    mcpServers: [],
    project: 'demo',
    conversationHistory: [],
  };
  const getToolsForAgent = async (ids: string[]) => ({
    tools: TOOLS.filter(t => ids.includes(t.serverId)),
    unavailable: [],
  });
  const skillManager = { getById: (id: string) => PLUGINS[id] ?? null };
  const mcpManager = { getToolsForAgent };
  const manager: any = {
    ...chatMethods,
    agents: new Map([[agent.id, agent]]),
    skillManager,
    mcpManager,
    executionManager: null,
    _isActiveTaskStatus: () => true,
    _listAvailableProjects: async () => [],
  };
  return { agent, manager, deps: { agentManager: manager, mcpManager, skillManager } };
}

test('the chat prompt breakdown splits plugins and MCP servers and matches the prompt', async () => {
  clearPromptBreakdowns();
  const { agent, manager } = makeManager('sandbox');
  // The cache marker is stripped before sending; sizes never count it.
  const { content: text, cachePrefixLength } = splitPromptCacheBoundary(
    await manager._buildSystemPrompt(agent, agent.id, 0)
  );

  const breakdown = getLastPromptBreakdown(agent.id);
  assert.ok(breakdown);
  assert.equal(breakdown.surface, 'chat');
  assert.equal(breakdown.stableChars, cachePrefixLength, 'cacheable prefix matches promptCache');
  assert.equal(breakdown.totalChars, text.length);
  assert.equal(
    breakdown.sections.reduce((sum, s) => sum + s.chars, 0),
    text.length,
    'every character belongs to exactly one section'
  );
  const byId = new Map(breakdown.sections.map(s => [s.id, s]));
  assert.equal(byId.has('tool_use'), false);
  for (const id of ['identity', 'rag_docs', 'plugins', 'mcp_tools', 'project']) {
    assert.ok(byId.has(id), `section ${id}`);
  }

  const plugins = byId.get('plugins');
  assert.deepEqual(
    plugins?.items?.map(i => [i.name, i.detail]),
    [
      ['Agent Plugin', 'agent'],
      ['Board Plugin', 'board'],
    ]
  );
  assert.ok(text.includes('B'.repeat(1200)));
  assert.equal(plugins?.items?.[1].chars, '\n[Board Plugin]:\n'.length + 1200 + 1);

  const mcp = byId.get('mcp_tools');
  assert.deepEqual(
    mcp?.items?.map(i => [i.name, i.detail]),
    [
      ['One', '1 tool'],
      ['Two', '2 tools'],
    ]
  );
  const serverChars = (mcp?.items || []).reduce((sum, i) => sum + i.chars, 0);
  assert.ok(serverChars > 0 && serverChars < (mcp?.chars ?? 0), 'header is outside items');
  assert.equal(byId.get('rag_docs')?.items?.[0].name, 'Guide');
  assert.equal(byId.get('plugins')?.cached, true, 'plugins are in the cached prefix');
  assert.equal(byId.get('mcp_tools')?.cached, true);
  assert.equal(byId.get('rag_docs')?.cached, false, 'RAG docs change per turn');
  assert.equal(byId.get('date')?.cached, false);
});

test('chat caches just the root guide pointer and reports it under Project Context', async () => {
  const { agent, manager, deps } = makeManager('sandbox');
  agent.project = 'gvinsot/PulsarTeam';
  let tree: string | null = null;
  manager.executionManager = { getFileTree: () => tree };
  const build = async () =>
    splitPromptCacheBoundary(await manager._buildSystemPrompt(agent, agent.id, 0));
  assert.doesNotMatch((await build()).content, /This repository has/);

  // Compare identical-sized trees, one with the two guide names masked.
  tree = 'README.md\nGUIDES.md\napi/';
  const baseline = splitPromptCacheBoundary(
    await manager._buildSystemPrompt({ ...agent }, agent.id, 0)
  );
  assert.ok(baseline.cachePrefixLength);
  tree = 'CLAUDE.md\nAGENTS.md\napi/';
  const pointer =
    '\nThis repository has AGENTS.md at its root: read it before your first edit (workflow, gates, invariants).';
  const first = await build();
  assert.ok(first.cachePrefixLength);
  const prefix = first.content.slice(0, first.cachePrefixLength);
  assert.ok(prefix.includes(pointer));
  assert.equal(first.content.length - baseline.content.length, pointer.length);
  assert.ok(
    first.cachePrefixLength / first.content.length >=
      baseline.cachePrefixLength / baseline.content.length
  );
  assert.doesNotMatch(prefix, /This repository has CLAUDE\.md/);
  assert.ok(prefix.includes(tree));
  assert.doesNotMatch(first.content.slice(first.cachePrefixLength), /This repository has/);
  const project = getLastPromptBreakdown(agent.id)?.sections.find(s => s.id === 'project');
  assert.equal(project?.cached, true);
  assert.deepEqual(project.items, [
    { name: 'AGENTS.md', chars: pointer.length, tokens: estimateTokens(pointer.length) },
  ]);
  const report = await callTool(deps, agent.id);
  assert.match(report, /Project Context \[project\].*\(cached\)/);
  assert.match(report, /Project Context — per item.*\n- AGENTS\.md:/);

  tree = 'CLAUDE.md\nsrc/';
  const next = await build();
  assert.equal(
    next.content.slice(0, next.cachePrefixLength),
    prefix.replace('CLAUDE.md\nAGENTS.md\napi/', tree)
  );
  agent.project = 'owner/other';
  manager.executionManager.getProject = () => 'gvinsot/PulsarTeam';
  assert.doesNotMatch((await build()).content, /This repository has|CLAUDE\.md/);
  manager.executionManager.getProject = () => agent.project;
  const switched = await build();
  assert.match(
    switched.content.slice(0, switched.cachePrefixLength),
    /This repository has CLAUDE\.md at its root/
  );
  assert.doesNotMatch(switched.content, /AGENTS\.md/);
});

test('a checkout without a root guide keeps its cached prefix even as files appear', async () => {
  const { agent, manager } = makeManager('sandbox');
  let tree = 'AGENTS.md/\ndocs/AGENTS.md\nCLAUDE.md.bak\nREADME.md';
  manager.executionManager = { getFileTree: () => tree };
  const build = () => manager._buildSystemPrompt(agent, agent.id, 0);
  assert.doesNotMatch(await build(), /This repository has/);
  tree = 'AGENTS.md';
  assert.doesNotMatch(await build(), /This repository has/);
  agent.project = null;
  assert.doesNotMatch(await build(), /This repository has|AGENTS\.md/);
  agent.project = 'demo';
  agent.projectChangedAt = '2026-12-20T12:00:00Z';
  assert.match(await build(), /This repository has AGENTS\.md at its root/);
});

test('a full root listing probes only guide names and shares the result across turns', async () => {
  const { agent, manager } = makeManager('sandbox');
  const probes: string[] = [];
  manager.executionManager = {
    getFileTree: () => Array.from({ length: ROOT_TREE_LIMIT }, (_, i) => String(i)).join('\n'),
    async listDir(id: string, name: string) {
      assert.equal(id, agent.id);
      probes.push(name);
      if (name === 'AGENTS.md') throw new Error('not found');
      return 'CLAUDE.md@\n';
    },
  };
  const build = () => manager._buildSystemPrompt(agent, agent.id, 0);
  for (const prompt of await Promise.all([build(), build()])) {
    assert.match(prompt, /This repository has CLAUDE\.md at its root/);
  }
  assert.deepEqual(probes, ['AGENTS.md', 'CLAUDE.md']);
});

test('Basic Tools directs chat and CLI agents to load Code Index before exploring code', async () => {
  const { agent, manager } = makeManager('sandbox');
  agent.skillLoading = 'lazy';
  agent.skills = ['skill-basic-tools', 'skill-code-index'];
  manager.skillManager.getById = (id: string) => BUILTIN_SKILLS.find(skill => skill.id === id);
  const chat = await manager._buildSystemPrompt(agent, agent.id, 0);
  const cli = await manager.buildRunnerInstructions(agent.id);
  for (const text of [chat, cli]) {
    assert.match(text, /For all code exploration, load skill-code-index/);
    assert.match(text, /^- skill-code-index — /m);
    assert.doesNotMatch(text, /Code Index MCP server is available|--- Tool Use ---|ensure_indexed/);
  }
  // Sandbox tool names only reach the sandbox; a CLI has its own tools.
  assert.equal(chat.match(/Use native tools/g)?.length, 1);
  assert.equal(chat.match(/Use read_file before/g)?.length, 1);
  assert.doesNotMatch(cli, /\b(read_file|edit_file|write_file|run_command|mcp_call)\b/);
  assert.match(cli, /Read a file before changing it/);
});

test('the runner instructions breakdown matches the instructions', async () => {
  clearPromptBreakdowns();
  const { agent, manager } = makeManager('claudecode');
  const text: string = await manager.buildRunnerInstructions(agent.id);
  assert.match(text, /list_mcps\(\{ server, tool \}\)/);
  assert.match(text, /update_task\(\{ status, comment \}\)/);
  const breakdown = getLastPromptBreakdown(agent.id);
  assert.ok(breakdown);
  assert.equal(breakdown.surface, 'runner');
  assert.equal(breakdown.totalChars, text.length);
  assert.equal(
    breakdown.sections.reduce((sum, s) => sum + s.chars, 0),
    text.length
  );
  const ids = breakdown.sections.map(s => s.id);
  assert.ok(ids.includes('pulsar_tools'));
  assert.ok(!ids.includes('mcp_tools'), 'runners get MCP tools natively, not in the prompt');
});

// ── The Prompt Inspector MCP tool ───────────────────────────────────────────

async function callTool(deps: any, agentId: string | null, args: Record<string, unknown> = {}) {
  const server = createPromptInspectorMcpServer(deps, agentId, null);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result: any = await client.callTool({ name: 'get_prompt_breakdown', arguments: args });
    return String(result.content?.[0]?.text ?? '');
  } finally {
    await client.close();
  }
}

test('get_prompt_breakdown shows a chat agent its sections, plugins and MCP servers', async () => {
  clearPromptBreakdowns();
  const { agent, deps } = makeManager('sandbox');
  const text = await callTool(deps, agent.id);
  assert.match(text, /System prompt of "Measured" \(chat\)/);
  assert.match(text, /Active Plugins \[plugins\]: \d+ chars, ~\d+ tokens/);
  assert.match(text, /- Board Plugin: \d+ chars, ~\d+ tokens, [\d.]+% \(board\)/);
  assert.match(text, /- Two: \d+ chars, ~\d+ tokens, [\d.]+% \(2 tools\)/);
  assert.match(text, /Native tool definitions \[native_tools\]/);
  assert.ok(getLastPromptBreakdown(agent.id), 'refresh rebuilt and recorded the prompt');
});

test('get_prompt_breakdown shows a CLI runner what list_mcps costs per server', async () => {
  clearPromptBreakdowns();
  const { agent, deps } = makeManager('claudecode');
  const text = await callTool(deps, agent.id, { max_items: 5 });
  assert.match(text, /System prompt of "Measured" \(runner\)/);
  assert.match(text, /list_mcps result \(on demand\) \[list_mcps\]/);
  assert.match(text, /- Two: \d+ chars, ~\d+ tokens \(2 tools\)/);
  assert.match(text, /- One: \d+ chars, ~\d+ tokens \(1 tool\)/);
  assert.doesNotMatch(text, /JSON:\n/);
});

test('JSON inspector counts the actual default gateway payload including hints', async () => {
  const { agent, deps } = makeManager('claudecode');
  const gateway = createPulsarGatewayMcpServer(
    deps.agentManager,
    deps.mcpManager,
    deps.skillManager,
    agent.id
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1.0.0' });
  await Promise.all([gateway.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const listing = await client.callTool({ name: 'list_mcps', arguments: {} });
    assert.ok(Array.isArray(listing.content));
    const [item] = listing.content;
    assert.ok(item?.type === 'text' && typeof item.text === 'string');
    const { breakdown, extras } = JSON.parse(await callTool(deps, agent.id, { format: 'json' }));
    assert.equal(breakdown.agentId, agent.id);
    assert.equal(extras[0].chars, item.text.length);
    assert.equal(extras[0].tokens, estimateTokens(item.text.length));
    const detail = await client.callTool({
      name: 'list_mcps',
      arguments: { server: 'Two', tool: 'search' },
    });
    assert.ok(Array.isArray(detail.content));
    const [selected] = detail.content;
    assert.ok(selected?.type === 'text' && typeof selected.text === 'string');
    assert.deepEqual(JSON.parse(selected.text).mcps[0].tools, [
      { name: 'search', description: 'Search things.', input_schema: TOOLS[1].inputSchema },
    ]);
  } finally {
    await client.close();
  }
});

test('get_prompt_breakdown needs an agent context and a known agent', async () => {
  const { deps } = makeManager('sandbox');
  assert.match(await callTool(deps, null), /No agent context/);
  assert.match(await callTool(deps, 'nobody'), /Agent not found/);
});

test('lazy skill loading shows deferred skills as their own section, per skill', async () => {
  clearPromptBreakdowns();
  const { agent, manager } = makeManager('sandbox');
  agent.skillLoading = 'lazy';
  agent.pinnedSkills = ['plugin-agent'];
  const { content: text } = splitPromptCacheBoundary(
    await manager._buildSystemPrompt(agent, agent.id, 0)
  );
  const breakdown = getLastPromptBreakdown(agent.id);
  assert.ok(breakdown);
  assert.equal(breakdown.totalChars, text.length);
  const byId = new Map(breakdown.sections.map(s => [s.id, s]));
  assert.deepEqual(
    byId.get('plugins')?.items?.map(i => i.name),
    ['Agent Plugin'],
    'pinned skill is loaded in full'
  );
  assert.deepEqual(
    byId.get('available_skills')?.items?.map(i => [i.name, i.detail]),
    [['Board Plugin', 'board']]
  );
  assert.equal(byId.get('available_skills')?.cached, true, 'the catalogue is stable');
  assert.equal(byId.get('project_tree')?.cached, true, 'the root tree is stable');
  assert.equal(byId.has('loaded_skills'), false, 'no hint before any load');
  assert.equal(byId.get('date')?.cached, false);
  assert.deepEqual(
    byId.get('mcp_tools')?.items?.map(i => i.name),
    ['One'],
    'only the pinned skill brings its MCP tools'
  );

  // A load adds only a per-turn hint; the cached prefix does not move.
  agent.loadedSkills = { taskId: null, ids: ['plugin-board'] };
  const after = splitPromptCacheBoundary(await manager._buildSystemPrompt(agent, agent.id, 0));
  const before = splitPromptCacheBoundary(
    await manager._buildSystemPrompt({ ...agent, loadedSkills: undefined }, agent.id, 0)
  );
  assert.equal(
    after.content.slice(0, after.cachePrefixLength),
    before.content.slice(0, before.cachePrefixLength)
  );
  const reloaded = new Map(getLastPromptBreakdown(agent.id)?.sections.map(s => [s.id, s]));
  assert.equal(reloaded.get('available_skills')?.cached, true);
  assert.equal(reloaded.has('loaded_skills'), false, 'last build had no loads');
  assert.match(
    after.content.slice(after.cachePrefixLength),
    /Skills already loaded in this task: plugin-board \(reload with load_skill if needed\)\./
  );
});
