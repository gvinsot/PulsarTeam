import test from 'node:test';
import assert from 'node:assert/strict';

import {
  resolveRunnerService,
  runnerServiceUrlFor,
  runnerServiceUrl,
} from '../execution/runnerRegistry.js';
import { isCliRunner, CLI_RUNNER_IDS } from '../runners.js';

// ─── CLI-runner single-source-of-truth: alias + casing resolution ───────────
// Regression coverage for the migration that removed the hand-rolled runner
// tables in chat.ts / llmProviders.ts / terminal.ts. The deprecated 'coder'
// alias and legacy casing must resolve to the claudecode runner service.

test('resolveRunnerService maps the deprecated coder alias to claudecode', () => {
  assert.equal(resolveRunnerService('coder'), 'claudecode');
});

test('resolveRunnerService lowercases legacy casing', () => {
  assert.equal(resolveRunnerService('ClaudeCode'), 'claudecode');
  assert.equal(resolveRunnerService('CODER'), 'claudecode');
});

test('resolveRunnerService passes through canonical CLI runner ids', () => {
  for (const id of CLI_RUNNER_IDS) {
    // Every CLI runner id resolves to a real runner-service entry.
    assert.ok(resolveRunnerService(id), `expected a service for '${id}'`);
  }
});

test('resolveRunnerService returns undefined for non-runner providers', () => {
  assert.equal(resolveRunnerService('openai'), undefined);
  assert.equal(resolveRunnerService(''), undefined);
});

test('runnerServiceUrlFor resolves the coder alias and honours CODER_SERVICE_URL', () => {
  const prev = process.env.CODER_SERVICE_URL;
  const prevCc = process.env.CLAUDECODE_SERVICE_URL;
  try {
    delete process.env.CLAUDECODE_SERVICE_URL;
    process.env.CODER_SERVICE_URL = 'http://legacy-coder:9000';
    // The legacy 'coder' runner resolves to claudecode and picks up the
    // legacy CODER_SERVICE_URL fallback that runnerServiceUrl('claudecode') honours.
    assert.equal(runnerServiceUrlFor('coder'), 'http://legacy-coder:9000');
    assert.equal(runnerServiceUrlFor('coder'), runnerServiceUrl('claudecode'));
  } finally {
    if (prev === undefined) delete process.env.CODER_SERVICE_URL;
    else process.env.CODER_SERVICE_URL = prev;
    if (prevCc === undefined) delete process.env.CLAUDECODE_SERVICE_URL;
    else process.env.CLAUDECODE_SERVICE_URL = prevCc;
  }
});

test('isCliRunner recognises the coder alias and mixed casing', () => {
  assert.equal(isCliRunner({ runner: 'coder' }), true);
  assert.equal(isCliRunner({ runner: 'ClaudeCode' }), true);
  assert.equal(isCliRunner({ runner: 'openai' }), false);
  assert.equal(isCliRunner({ runner: 'sandbox' }), false);
});

test('two agents with the same runner use independent node services across repeated binds', async t => {
  const prior = process.env.RUNNER_NODE_POOLS;
  t.after(() => {
    if (prior === undefined) delete process.env.RUNNER_NODE_POOLS;
    else process.env.RUNNER_NODE_POOLS = prior;
  });
  process.env.RUNNER_NODE_POOLS = 'codex@server-a,codex@server-b';
  const { ExecutionManager } = await import('../execution/executionManager.js');
  const { updateTaskSchema } = await import('../../schemas/tasks.js');
  const nodes = new Map([
    ['alice', 'server-a'],
    ['bob', 'server-b'],
  ]);
  const manager = new ExecutionManager({
    resolveNode: id => nodes.get(id),
    resolveProvider: () => 'codex',
  });
  manager.bindAgent('alice', 'codex');
  manager.bindAgent('bob', 'codex');
  const urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    urls.push(new URL(url).hostname);
    return Response.json({ ok: true });
  });
  await Promise.all(['alice', 'bob'].map(id => manager.getTerminalSession(id)));
  manager.bindAgent('alice', 'codex');
  await manager.getTerminalSession('alice');
  assert.deepEqual(urls, ['codex-on-server-a', 'codex-on-server-b', 'codex-on-server-a']);
  assert.equal(updateTaskSchema.safeParse({ runnerNode: 'server-a' }).success, true);
  assert.equal(updateTaskSchema.safeParse({ runnerNode: null }).success, true);
  assert.equal(updateTaskSchema.safeParse({ runnerNode: 'unlisted' }).success, false);
  assert.throws(() => runnerServiceUrl('codex', 'not-a-pool'));
  assert.throws(() => runnerServiceUrl('sandbox', 'server-b'));
});

test('hardware selections persist without a matching host; Apple requires its integrated GPU', async () => {
  const { taskPlacementSchema, updateTaskSchema } = await import('../../schemas/tasks.js');
  for (const schema of [taskPlacementSchema, updateTaskSchema]) {
    for (const cpu of ['amd-x64', 'intel-x64', 'arm64', 'apple-silicon']) {
      for (const gpu of ['none', 'rocm', 'nvidia', 'apple-silicon']) {
        assert.equal(
          schema.safeParse({ runnerHardware: { cpu, gpu } }).success,
          cpu !== 'apple-silicon' || gpu === 'apple-silicon'
        );
      }
    }
    assert.equal(schema.safeParse({ runnerHardware: null }).success, true);
    assert.equal(
      schema.safeParse({ runnerHardware: { cpu: 'unlisted', gpu: 'none' } }).success,
      false
    );
  }
});

test('placement checks only matching pools, keeps affinity and reports offline and absent hardware', async t => {
  const { selectTaskNode } = await import('../execution/taskPlacement.js');
  const oldPools = process.env.RUNNER_NODE_POOLS;
  const oldHardware = process.env.RUNNER_POOL_HARDWARE;
  t.after(() => {
    if (oldPools === undefined) delete process.env.RUNNER_NODE_POOLS;
    else process.env.RUNNER_NODE_POOLS = oldPools;
    if (oldHardware === undefined) delete process.env.RUNNER_POOL_HARDWARE;
    else process.env.RUNNER_POOL_HARDWARE = oldHardware;
  });
  process.env.RUNNER_NODE_POOLS = 'codex@host-a,codex@host-b,claudecode@host-c,codex@host-z';
  process.env.RUNNER_POOL_HARDWARE =
    'host-a=amd-x64/rocm,host-b=amd-x64/rocm,host-c=amd-x64/rocm,host-z=arm64/nvidia';
  const calls: string[] = [];
  let ready = 'codex-on-host-b';
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const { hostname, pathname } = new URL(url);
    assert.equal(pathname, '/health');
    calls.push(hostname);
    if (ready !== hostname) throw new Error('getaddrinfo ENOTFOUND');
    return new Response('ok');
  });
  const task = { runnerHardware: { cpu: 'amd-x64', gpu: 'rocm' } as const };
  assert.equal(await selectTaskNode('codex', task, 'host-b'), 'host-b');
  assert.deepEqual(calls.splice(0), ['codex-on-host-b']);
  assert.equal(await selectTaskNode('codex', task, 'host-a'), 'host-b');
  assert.deepEqual(calls.splice(0), ['codex-on-host-a', 'codex-on-host-b']);
  ready = '';
  await assert.rejects(
    selectTaskNode('codex', task),
    /No reachable codex runner for amd-x64 \/ rocm/
  );
  assert.deepEqual(calls.splice(0), ['codex-on-host-a', 'codex-on-host-b']);
  await assert.rejects(
    selectTaskNode('codex', { runnerHardware: { cpu: 'intel-x64', gpu: 'nvidia' } }),
    /no matching pool configured/
  );
  assert.equal(await selectTaskNode('codex', {}), null);
  assert.deepEqual(calls, []);
  await assert.rejects(
    selectTaskNode('codex', { runnerNode: 'host-a' }),
    /No reachable codex runner for host-a/
  );
});

test('Gemini is selectable and routes execution to its own service', async t => {
  const { createAgentSchema } = await import('../../schemas/agents.js');
  assert.equal(
    createAgentSchema.safeParse({
      name: 'Gemini agent',
      runner: 'gemini',
      boardId: '00000000-0000-4000-8000-000000000001',
    }).success,
    true
  );
  assert.equal(isCliRunner({ runner: 'gemini' }), true);
  assert.equal(resolveRunnerService('Gemini'), 'gemini');
  const prior = process.env.GEMINI_SERVICE_URL;
  t.after(() => {
    if (prior === undefined) delete process.env.GEMINI_SERVICE_URL;
    else process.env.GEMINI_SERVICE_URL = prior;
  });
  delete process.env.GEMINI_SERVICE_URL;
  assert.equal(runnerServiceUrl('gemini'), 'http://gemini-service:8000');
  process.env.GEMINI_SERVICE_URL = 'http://gemini-test:8000';
  assert.equal(runnerServiceUrlFor('gemini'), 'http://gemini-test:8000');
});
