import test from 'node:test';
import assert from 'node:assert/strict';
import { TerminalGrid } from '../terminalGrid.ts';

const local = { cols: 120, rows: 40 };
const other = { cols: 80, rows: 25 };

test('rapid typing sends one resize while waiting for the runner', () => {
  const grid = new TerminalGrid(local);
  const frames: unknown[] = [];
  const ws = { send: (frame: unknown) => frames.push(frame) };
  grid.claim(ws, local, true);
  assert.equal(frames.length, 0); // already in the handshake
  grid.receive(other);
  grid.claim(ws, local, false); // passive layout
  assert.equal(frames.length, 0);
  for (let i = 0; i < 50; i++) grid.claim(ws, { ...local }, true);
  grid.receive(local);
  grid.claim(ws, local, true);
  assert.deepEqual(frames, [JSON.stringify({ type: 'resize', ...local })]);

  grid.receive(other);
  grid.claim(ws, local, true);
  assert.equal(frames.length, 2); // a new interaction can reclaim the grid
});

test('a viewport change can supersede an in-flight resize', () => {
  const grid = new TerminalGrid(local);
  const frames: unknown[] = [];
  const ws = { send: (frame: unknown) => frames.push(frame) };
  grid.receive(local);
  grid.claim(ws, other, false);
  grid.claim(ws, local, false);
  assert.deepEqual(
    frames,
    [other, local].map(size => JSON.stringify({ type: 'resize', ...size }))
  );
});
