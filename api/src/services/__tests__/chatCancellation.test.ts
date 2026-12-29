import { asManager } from './helpers/fakeManager.js';
import { deferred } from './helpers/deferred.js';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { cancellable } from '../agentManager/cancellation.js';
import { toolsMethods } from '../agentManager/tools.js';
import { HANDLERS } from '../agentManager/tools/handlers.js';

test('cancellation releases a stalled operation and refuses already-stopped work', async () => {
  const controller = new AbortController();
  const pending = deferred<string>();
  const result = cancellable(controller.signal, () => pending.promise);
  controller.abort();
  await assert.rejects(result, /Agent stopped by user/);
  pending.reject(new Error('late provider failure'));
  await assert.rejects(
    cancellable(controller.signal, async () => assert.fail('must not dispatch')),
    /Agent stopped by user/
  );
});

test('Stop during a native tool prevents the remaining batch from executing', async () => {
  const controller = new AbortController();
  const entered = deferred<void>();
  const finish = deferred<void>();
  let calls = 0;
  const handler = mock.method(HANDLERS, 'list_projects', async () => {
    calls++;
    entered.resolve();
    await finish.promise;
    return { success: true, result: 'projects' };
  });
  try {
    const manager = { agents: new Map([['agent', { id: 'agent', name: 'Test' }]]) };
    const result = toolsMethods._processToolCalls.call(
      asManager(manager),
      'agent',
      [
        { id: 'one', name: 'list_projects', arguments: {} },
        { id: 'two', name: 'list_projects', arguments: {} },
      ],
      null,
      0,
      controller.signal
    );
    await entered.promise;
    controller.abort();
    finish.resolve();
    await assert.rejects(result, /Agent stopped by user/);
    assert.equal(calls, 1);
  } finally {
    handler.mock.restore();
  }
});
