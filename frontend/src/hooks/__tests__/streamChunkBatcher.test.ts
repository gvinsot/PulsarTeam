import test from 'node:test';
import assert from 'node:assert/strict';
import { appendChunks, createChunkBatcher, STREAM_FLUSH_MS } from '../streamChunkBatcher.ts';

function harness() {
  const applied: Array<Map<string, string>> = [];
  const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
  const batcher = createChunkBatcher({
    apply: batch => applied.push(batch),
    schedule: (fn, ms) => {
      const timer = { fn, ms, cancelled: false };
      timers.push(timer);
      return timer;
    },
    cancel: handle => {
      (handle as { cancelled: boolean }).cancelled = true;
    },
  });
  const fire = () => timers.filter(t => !t.cancelled).forEach(t => t.fn());
  return { batcher, applied, timers, fire };
}

test('many chunks in one window produce a single state update', () => {
  const { batcher, applied, timers, fire } = harness();
  for (let i = 0; i < 50; i++) batcher.push(i % 2 ? 'a' : 'b', String(i % 10));
  assert.equal(applied.length, 0, 'nothing is applied before the window ends');
  assert.equal(timers.length, 1, 'one timer for the whole burst');
  assert.equal(timers[0].ms, STREAM_FLUSH_MS);
  fire();
  assert.equal(applied.length, 1);
  assert.equal(applied[0].get('a'), '1357913579135791357913579');
  assert.equal(applied[0].get('b'), '0246802468024680246802468');
  batcher.push('a', 'next');
  assert.equal(timers.length, 2, 'a new burst schedules a new flush');
});

test('flush applies now and cancels the timer; discard and dispose drop chunks', () => {
  const { batcher, applied, timers, fire } = harness();
  batcher.push('a', 'x');
  batcher.flush();
  assert.equal(applied.length, 1);
  assert.equal(timers[0].cancelled, true);
  batcher.flush();
  assert.equal(applied.length, 1, 'an empty flush applies nothing');

  batcher.push('a', 'old');
  batcher.push('b', 'keep');
  batcher.discard('a');
  fire();
  assert.deepEqual([...applied[1]], [['b', 'keep']]);

  batcher.push('a', 'y');
  batcher.discard();
  batcher.push('b', 'z');
  batcher.dispose();
  fire();
  assert.equal(applied.length, 2, 'disposed and discarded chunks are never applied');
  batcher.push('a', '');
  assert.equal(timers.filter(t => !t.cancelled).length, 0, 'empty chunks schedule nothing');
});

test('appendChunks concatenates per agent and keeps the reference when empty', () => {
  const prev = { a: 'Hello', c: 'unchanged' };
  const next = appendChunks(
    prev,
    new Map([
      ['a', ' world'],
      ['b', 'new'],
    ])
  );
  assert.deepEqual(next, { a: 'Hello world', b: 'new', c: 'unchanged' });
  assert.equal(prev.a, 'Hello');
  assert.equal(appendChunks(prev, new Map()), prev);
});
