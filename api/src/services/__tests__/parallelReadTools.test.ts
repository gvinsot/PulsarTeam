// Parallel read-only tool calls (agentManager/parallelTools.ts + tools.ts).
// ADR docs/adr-sandbox-agentic-loop-2026-11-06.md, Lot 3 §8. Acceptance: with a
// fake provider, consecutive reads run concurrently (capped), results keep the
// call order and their toolCallId, and a write between two reads stays a
// barrier.
import { asManager } from './helpers/fakeManager.js';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';

const realAgentTools = await import('../agentTools.js');
const log: string[] = [];
let inFlight = 0;
let maxInFlight = 0;
const DELAYS: Record<string, number> = {};

mock.module('../agentTools.js', {
  namedExports: {
    ...realAgentTools,
    executeTool: async (tool: string, args: string[]) => {
      const key = `${tool}:${args[0]}`;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      log.push(`start ${key}`);
      await new Promise(r => setTimeout(r, DELAYS[key] ?? 20));
      log.push(`end ${key}`);
      inFlight--;
      if (args[0] === 'missing') return { success: false, error: 'not found' };
      return { success: true, result: `content of ${key}` };
    },
  },
});
mock.module('../../routes/github.js', {
  namedExports: { getGitHubCredentialsForAgent: async () => null },
});

const { toolsMethods } = await import('../agentManager/tools.js');
const { planToolBatches, mapWithConcurrency, READ_CONCURRENCY } =
  await import('../agentManager/parallelTools.js');

function makeManager(agentExtra: Record<string, unknown> = {}) {
  const events: Array<{ name: string; payload: any }> = [];
  let ensured = 0;
  let bound = 0;
  const manager = {
    agents: new Map([['a1', { id: 'a1', name: 'Dev', project: 'org/repo', ...agentExtra }]]),
    resolveLlmConfig: () => ({}),
    executionManager: {
      bindAgent: () => {
        bound++;
      },
      ensureProject: async () => {
        ensured++;
      },
      hasEnvironment: () => true,
    },
    scheduleCodeIndexUpdate: () => {},
    _emit: (name: string, payload: any) => events.push({ name, payload }),
  };
  return { manager, events, counts: () => ({ ensured, bound }) };
}

const call = (id: string, name: string, args: Record<string, unknown>) => ({
  id,
  name,
  arguments: args,
});

function run(manager: object, calls: ReturnType<typeof call>[]) {
  return toolsMethods._processToolCalls.call(asManager(manager), 'a1', calls, null, 0);
}

test.beforeEach(() => {
  log.length = 0;
  inFlight = 0;
  maxInFlight = 0;
  for (const k of Object.keys(DELAYS)) delete DELAYS[k];
});

test('consecutive reads run concurrently and results keep call order + toolCallId', async () => {
  const { manager, events, counts } = makeManager();
  // The first read is the slowest: it finishes last but its result stays first.
  DELAYS['read_file:a.ts'] = 60;
  const results = await run(manager, [
    call('c1', 'read_file', { path: 'a.ts' }),
    call('c2', 'read_file', { path: 'b.ts' }),
    call('c3', 'list_dir', { path: 'src' }),
    call('c4', 'search_files', { pattern: '*.ts', query: 'foo' }),
  ]);
  assert.equal(maxInFlight, 4, 'all four reads were in flight together');
  assert.deepEqual(
    results.map((r: any) => r.toolCallId),
    ['c1', 'c2', 'c3', 'c4']
  );
  assert.equal(results[0].result, 'content of read_file:a.ts');
  assert.equal(results[2].tool, 'list_dir');
  assert.ok(results.every((r: any) => typeof r.durationMs === 'number'));
  assert.ok(results[0].durationMs >= 50, 'duration is per call, not per batch');
  assert.deepEqual(counts(), { ensured: 1, bound: 1 }, 'environment set up once per turn');
  assert.equal(events.filter(e => e.name === 'agent:tool:start').length, 4);
  assert.equal(events.filter(e => e.name === 'agent:tool:result').length, 4);
});

test('a write between two runs of reads is a barrier', async () => {
  const { manager } = makeManager();
  const results = await run(manager, [
    call('r1', 'read_file', { path: 'a.ts' }),
    call('r2', 'read_file', { path: 'b.ts' }),
    call('w1', 'write_file', { path: 'c.ts', content: 'x' }),
    call('r3', 'read_file', { path: 'c.ts' }),
    call('r4', 'read_file', { path: 'd.ts' }),
  ]);
  assert.deepEqual(
    results.map((r: any) => r.toolCallId),
    ['r1', 'r2', 'w1', 'r3', 'r4']
  );
  const at = (entry: string) => log.indexOf(entry);
  assert.ok(at('start write_file:c.ts') > at('end read_file:a.ts'));
  assert.ok(at('start write_file:c.ts') > at('end read_file:b.ts'));
  assert.ok(at('start read_file:c.ts') > at('end write_file:c.ts'));
  assert.ok(at('start read_file:d.ts') > at('end write_file:c.ts'));
  assert.equal(maxInFlight, 2);
});

test('concurrency is capped', async () => {
  const { manager } = makeManager();
  const calls = Array.from({ length: 10 }, (_, i) => call(`c${i}`, 'read_file', { path: `f${i}` }));
  const results = await run(manager, calls);
  assert.equal(maxInFlight, READ_CONCURRENCY);
  assert.deepEqual(
    results.map((r: any) => r.toolCallId),
    calls.map(c => c.id)
  );
});

test('a terminal update_task stops the batch before later side effects', async () => {
  const { manager } = makeManager({ project: null });
  const results = await run(
    {
      ...manager,
      _resolveTaskRef: async () => ({ task: { id: 't', text: 'Task' }, agentId: 'a1' }),
      recordTaskCompletion: async () => ({ success: true, isTerminal: true }),
    },
    [
      call('done', 'update_task', { task_id: 't', comment: 'Finished' }),
      call('late', 'write_file', { path: 'late.ts', content: 'oops' }),
    ]
  );
  assert.equal(results[0].isTerminal, true);
  assert.deepEqual(log, []);
  assert.equal(results.length, 1);
});

test('list_dir refreshes after a write, a command or a change of project', async () => {
  const { manager } = makeManager();
  const list = call('ls', 'list_dir', { path: 'src' });
  await run(manager, [list, call('w', 'write_file', { path: 'src/a', content: 'x' }), list]);
  await run(manager, [call('c', 'run_command', { command: 'touch src/b' }), list]);
  const agent = manager.agents.get('a1');
  assert.ok(agent);
  agent.project = 'org/other';
  await run(manager, [list]);
  assert.equal(log.filter(entry => entry === 'start list_dir:src').length, 4);
});

test('a cached list_dir is subject to the current tool hooks', async () => {
  const hooks = {
    enabled: false,
    rules: [
      {
        id: 'deny',
        name: 'deny',
        enabled: true,
        pattern: 'src',
        action: 'block',
        tools: ['list_dir'],
      },
    ],
  };
  const { manager } = makeManager({ toolHooks: hooks });
  const list = call('ls', 'list_dir', { path: 'src' });
  await run(manager, [list]);
  hooks.enabled = true;
  const [blocked] = await run(manager, [list]);
  assert.equal(blocked.success, false);
  assert.match(blocked.error, /Blocked/);
});

test('tool hooks, errors and the list_dir cache still apply inside a parallel run', async () => {
  const { manager, events } = makeManager({
    toolHooks: {
      enabled: true,
      rules: [
        {
          id: 'r1',
          name: 'no secrets',
          enabled: true,
          pattern: 'secret',
          action: 'block',
          tools: ['read_file'],
        },
      ],
    },
  });
  const results = await run(manager, [
    call('c1', 'read_file', { path: 'secret.env' }),
    call('c2', 'read_file', { path: 'missing' }),
    call('c3', 'list_dir', { path: 'src' }),
  ]);
  assert.deepEqual(
    results.map((r: any) => [r.toolCallId, r.success]),
    [
      ['c1', false],
      ['c2', false],
      ['c3', true],
    ]
  );
  assert.ok(!log.includes('start read_file:secret.env'), 'the hook blocked before execution');
  assert.ok(events.some(e => e.name === 'agent:tool:error' && e.payload.args[0] === 'missing'));
  // The cached listing answers the next turn without a runner call.
  log.length = 0;
  const again = await run(manager, [call('c4', 'list_dir', { path: 'src' })]);
  assert.equal(again[0].result, 'content of list_dir:src');
  assert.equal(again[0].toolCallId, 'c4');
  assert.deepEqual(log, []);
});

test('planToolBatches groups only consecutive read-only calls', () => {
  const plan = planToolBatches([
    { tool: 'read_file' },
    { tool: 'run_command' },
    { tool: 'read_file' },
    { tool: 'glob' },
    { tool: 'update_task' },
    { tool: 'list_dir' },
    { tool: 'read_file', error: 'bad args' },
  ]);
  assert.deepEqual(
    plan.map(b => [b.parallel, b.calls.map(c => c.tool)]),
    [
      [false, ['read_file']],
      [false, ['run_command']],
      [true, ['read_file', 'glob']],
      [false, ['update_task']],
      [false, ['list_dir']],
      [false, ['read_file']],
    ]
  );
});

test('mapWithConcurrency keeps input order', async () => {
  const out = await mapWithConcurrency([30, 5, 15], 2, async ms => {
    await new Promise(r => setTimeout(r, ms));
    return ms;
  });
  assert.deepEqual(out, [30, 5, 15]);
});
