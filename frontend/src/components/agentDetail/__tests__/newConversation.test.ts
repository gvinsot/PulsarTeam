import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startNewConversation } from '../newConversation.ts';

function run(isBusy: boolean, accepted: boolean) {
  const calls: string[] = [];
  const outcome = startNewConversation({
    isBusy,
    confirm: () => {
      calls.push('confirm');
      return accepted;
    },
    reloadContext: async () => {
      calls.push('reload');
    },
  });
  return { calls, outcome };
}

test('a busy agent is never reloaded, nor is the user prompted', async () => {
  const { calls, outcome } = run(true, true);
  assert.equal(await outcome, 'busy');
  assert.deepEqual(calls, []);
});

test('declining the confirmation keeps the conversation', async () => {
  const { calls, outcome } = run(false, false);
  assert.equal(await outcome, 'cancelled');
  assert.deepEqual(calls, ['confirm']);
});

test('confirming reloads the agent context', async () => {
  const { calls, outcome } = run(false, true);
  assert.equal(await outcome, 'started');
  assert.deepEqual(calls, ['confirm', 'reload']);
});

test('a failed reload is reported to the caller', async () => {
  await assert.rejects(
    startNewConversation({
      isBusy: false,
      confirm: () => true,
      reloadContext: () => Promise.reject(new Error('offline')),
    }),
    /offline/
  );
});
