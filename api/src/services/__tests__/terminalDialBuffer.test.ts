import test from 'node:test';
import assert from 'node:assert/strict';
import { createDialBuffer } from '../execution/terminalDialBuffer.js';

test('frames typed while dialling are forwarded in order, then live', () => {
  const sent: [string, boolean][] = [];
  const buffer = createDialBuffer((data, binary) => sent.push([data.toString(), binary]));
  buffer.send(Buffer.from('a'), true);
  buffer.send(Buffer.from('{"type":"refresh"}'), false);
  assert.deepEqual(sent, []);
  buffer.open();
  buffer.send(Buffer.from('b'), true);
  assert.deepEqual(sent, [
    ['a', true],
    ['{"type":"refresh"}', false],
    ['b', true],
  ]);
});

test('overflow is reported while dialling and never applies once open', () => {
  const buffer = createDialBuffer(() => {}, 3);
  assert.equal(buffer.send(Buffer.from('abc'), true), true);
  assert.equal(buffer.send(Buffer.from('d'), true), false);
  buffer.open();
  assert.equal(buffer.send(Buffer.from('abcdef'), true), true);
});
