import test from 'node:test';
import assert from 'node:assert/strict';
import {
  INPUT_QUEUE_MAX_CHARS,
  INPUT_QUEUE_TTL_MS,
  TerminalInputQueue,
} from '../terminalInputQueue.ts';

test('input typed while disconnected is delivered once, in order', () => {
  const queue = new TerminalInputQueue();
  for (const key of ['h', 'é', '\r']) queue.push(key, 1000);
  assert.equal(queue.take(2000), 'hé\r');
  assert.equal(queue.take(2000), '');
});

test('stale input is dropped as a whole', () => {
  const queue = new TerminalInputQueue();
  queue.push('old', 0);
  assert.equal(queue.take(INPUT_QUEUE_TTL_MS + 1), '');
  queue.push('old', 0);
  queue.push('new', INPUT_QUEUE_TTL_MS + 1);
  assert.equal(queue.take(INPUT_QUEUE_TTL_MS + 2), 'new');
});

test('queue is bounded', () => {
  const queue = new TerminalInputQueue();
  queue.push('a', 0);
  queue.push('x'.repeat(INPUT_QUEUE_MAX_CHARS), 0);
  assert.equal(queue.take(0), 'a');
});
