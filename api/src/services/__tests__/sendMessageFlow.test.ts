import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AgentManager } from '../agentManager.js';
import type { NativeToolCall } from '../nativeTools.js';

// The outcomes of a chat turn that surround the native tool loop: the lock,
// retries, failures, Stop and history pruning. The loop itself is covered by
// nativeToolBudget.test.ts and nativeLoopGuard.test.ts.

type StreamResult = Awaited<ReturnType<AgentManager['_streamAndContinue']>>;

function answer(text: string, toolCalls: NativeToolCall[] = []): StreamResult {
  return {
    fullResponse: text,
    thinkingBuffer: '',
    finishReason: 'stop',
    inputTokens: 1,
    outputTokens: 1,
    durationMs: 1,
    llmCalls: 1,
    toolCalls,
  };
}

async function setup(stream: AgentManager['_streamAndContinue']) {
  const manager = new AgentManager({ emit() {}, to: () => ({ emit() {} }) }, null, null);
  const { id } = await manager.create({ name: 'Dev', runner: 'sandbox' });
  const agent = manager.agents.get(id);
  assert.ok(agent);
  manager._buildSystemPrompt = async () => 'system';
  manager._processPostResponseActions = async () => ({ earlyReturn: null });
  manager._streamAndContinue = stream;
  return { manager, agent, id: agent.id };
}

/** Run a turn whose backoff timers fire at once. */
async function withoutBackoff<T>(t: TestContext, run: () => Promise<T>): Promise<T> {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let settled = false;
  const result = run().finally(() => (settled = true));
  result.catch(() => {});
  while (!settled) {
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(60_000);
  }
  return result;
}

test('a second message is refused while a turn runs, and a stale lock is cleared', async () => {
  let release = () => {};
  const gate = new Promise<void>(resolve => (release = resolve));
  const { manager, id } = await setup(async () => {
    await gate;
    return answer('done');
  });
  const running = manager.sendMessage(id, 'first');
  assert.equal(await manager.sendMessage(id, 'first'), null, 'a duplicate is ignored');
  await assert.rejects(manager.sendMessage(id, 'second'), /already processing/);
  release();
  assert.equal(await running, 'done');

  manager._chatLocks.set(id, 'left by a dead turn');
  assert.equal(await manager.sendMessage(id, 'third'), 'done');
  assert.equal(manager._chatLocks.size, 0);
});

test('a lost connection is retried and leaves one user message in the history', async t => {
  let attempts = 0;
  const { manager, agent, id } = await setup(async () => {
    if (++attempts < 3) throw new Error('socket hang up');
    return answer('recovered');
  });
  assert.equal(await withoutBackoff(t, () => manager.sendMessage(id, 'hello')), 'recovered');
  assert.equal(attempts, 3);
  assert.deepEqual(
    agent.conversationHistory.map(m => [m.role, m.content]),
    [
      ['user', 'hello'],
      ['assistant', 'recovered'],
    ]
  );
  assert.equal(agent._streamRetryCount, undefined);
  assert.equal(agent.status, 'idle');
  assert.equal(manager._chatLocks.size, 0);
});

test('a retry sends and stores the images of the message again', async t => {
  const image = { mediaType: 'image/png', data: 'AAAA' };
  const sent: unknown[] = [];
  const { manager, agent, id } = await setup(async (_a, _id, messages) => {
    sent.push(messages.at(-1)?.images);
    if (sent.length < 2) throw new Error('socket hang up');
    return answer('a cat');
  });
  await withoutBackoff(t, () =>
    manager.sendMessage(id, 'what is this?', undefined, 0, null, [image])
  );
  assert.deepEqual(sent, [[image], [image]]);
  assert.deepEqual(agent.conversationHistory[0].images, [image]);
});

test('resending leaves a message merged during compaction in the history', async () => {
  let requests = 0;
  const { manager, agent, id } = await setup(async () => {
    if (++requests === 1) throw new Error('context window exceeded');
    return answer('recovered');
  });
  manager._assembleMessages = async () => ({
    managesContext: false,
    isTaskExecution: true,
    activeTaskId: null,
  });
  manager._compactHistory = async () => {
    agent.conversationHistory.push({ role: 'assistant', content: 'merged' });
  };
  await manager.sendMessage(id, 'test');
  assert.deepEqual(
    agent.conversationHistory.map(m => m.content),
    ['merged', 'test', 'recovered']
  );
});

test('a connection that stays down fails after three retries', async t => {
  let attempts = 0;
  const { manager, agent, id } = await setup(async () => {
    attempts++;
    throw new Error('socket hang up');
  });
  await assert.rejects(
    withoutBackoff(t, () => manager.sendMessage(id, 'hello')),
    /socket hang up/
  );
  assert.equal(attempts, 4);
  assert.equal(agent.metrics.errors, 1, 'only the failed turn records an error');
  assert.equal(agent.status, 'error');
  assert.equal(agent._streamRetryCount, undefined);
  assert.equal(manager._chatLocks.size, 0);
});

test('a failed prompt setup releases the lock and controller for the next turn', async () => {
  const { manager, agent, id } = await setup(async () => answer('ok'));
  manager._buildSystemPrompt = async () => {
    throw new Error('prompt unavailable');
  };
  await assert.rejects(manager.sendMessage(id, 'first'), /prompt unavailable/);
  assert.equal(manager.abortControllers.size, 0);
  assert.equal(manager._chatLocks.size, 0);
  assert.equal(agent.status, 'error');
  manager._buildSystemPrompt = async () => 'system';
  assert.equal(await manager.sendMessage(id, 'retry'), 'ok');
});

test('Stop during reactive compaction prevents resending and preserves the user message', async () => {
  let requests = 0;
  const { manager, agent, id } = await setup(async () => {
    if (++requests === 1) throw new Error('context window exceeded');
    return answer('unexpected');
  });
  manager._assembleMessages = async () => ({
    managesContext: false,
    isTaskExecution: true,
    activeTaskId: null,
  });
  manager._compactHistory = async () => {
    assert.equal(manager._chatLocks.get(id), 'first');
    manager.abortControllers.get(id)?.abort();
  };
  await assert.rejects(manager.sendMessage(id, 'first'), /Agent stopped by user/);
  assert.equal(requests, 1);
  assert.equal(agent.conversationHistory.at(-1)?.content, 'first');
  assert.equal(agent._compactionRetried, undefined);
  assert.equal(agent.status, 'idle');
});

test('an authentication error fails at once', async () => {
  let attempts = 0;
  const { manager, agent, id } = await setup(async () => {
    attempts++;
    throw Object.assign(new Error('invalid key'), { status: 401 });
  });
  await assert.rejects(manager.sendMessage(id, 'hello'), /invalid key/);
  assert.equal(attempts, 1);
  assert.equal(agent.status, 'error');
  assert.equal(agent.metrics.errors, 1);
  assert.equal(manager.abortControllers.has(id), false);
});

test('an error after a tool ran is not retried', async () => {
  let attempts = 0;
  const { manager, agent, id } = await setup(async () => {
    if (++attempts > 1) throw new Error('socket hang up');
    return answer('', [{ id: 'c1', name: 'read_file', arguments: { path: 'a' } }]);
  });
  manager._processToolCalls = async (_id, calls) =>
    calls.map(call => ({ toolCallId: call.id, tool: call.name, success: true, result: 'a' }));
  await assert.rejects(manager.sendMessage(id, 'hello'), /socket hang up/);
  assert.equal(attempts, 2);
  assert.ok(agent.actionLogs.some(l => l.message.includes('not retrying')));
});

test('Stop during the stream ends the turn as idle, without a retry', async () => {
  let attempts = 0;
  let started = () => {};
  const streaming = new Promise<void>(resolve => (started = resolve));
  const { manager, agent, id } = await setup(async (_a, _id, _m, _c, _s, abort) => {
    attempts++;
    started();
    await new Promise((_, reject) =>
      abort.signal.addEventListener('abort', () => reject(new Error('aborted by the SDK')))
    );
    return answer('never');
  });
  const turn = manager.sendMessage(id, 'hello');
  await streaming;
  manager.abortControllers.get(id)?.abort();
  await assert.rejects(turn, /Agent stopped by user/);
  assert.equal(attempts, 1);
  assert.equal(agent.status, 'idle');
  assert.equal(manager._chatLocks.size, 0);
});

test('a rate limit ends the turn quietly and schedules a recheck', async t => {
  const { manager, agent, id } = await setup(async () => {
    throw Object.assign(new Error('Rate limit reached'), {
      isRateLimit: true,
      retryAt: Date.now() + 1000,
      resetLabel: '5pm',
    });
  });
  let rechecks = 0;
  const chunks: string[] = [];
  const result = await withoutBackoff(t, async () => {
    const response = await manager.sendMessage(id, 'hello', chunk => chunks.push(chunk));
    manager._recheckConditionalTransitions = () => void rechecks++;
    return response;
  });
  t.mock.timers.tick(60_000);
  assert.equal(result, '');
  assert.match(chunks.join(''), /auto-retry at 5pm/);
  assert.equal(rechecks, 1);
  assert.equal(agent.status, 'idle');
  assert.equal(manager._chatLocks.size, 0);
});

test('without an active task the history is pruned to 30 entries plus its summary', async () => {
  const { manager, agent, id } = await setup(async () => answer('ok'));
  agent.conversationHistory = [
    { role: 'assistant', content: 'summary', type: 'compaction-summary' },
    ...Array.from({ length: 40 }, (_, i) => ({ role: 'user', content: `m${i}` })),
  ];
  await manager.sendMessage(id, 'latest');
  assert.equal(agent.conversationHistory.length, 31);
  assert.equal(agent.conversationHistory[0].content, 'summary');
  assert.equal(agent.conversationHistory[1].content, 'm12');
  assert.equal(agent.conversationHistory.at(-1)?.content, 'ok');
});

test('a post-response action may replace the answer', async () => {
  const { manager, agent, id } = await setup(async () => answer('raw'));
  manager._processPostResponseActions = async () => ({ earlyReturn: 'replaced' });
  assert.equal(await manager.sendMessage(id, 'hello'), 'replaced');
  assert.equal(agent.status, 'idle');
  assert.equal(manager._chatLocks.size, 0);
  assert.equal(manager.abortControllers.size, 0);
});
