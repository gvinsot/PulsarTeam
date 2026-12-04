import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseMaxToolRounds } from '../maxToolRounds.ts';

test('empty or invalid input means the default (null)', () => {
  assert.equal(parseMaxToolRounds(''), null);
  assert.equal(parseMaxToolRounds('  '), null);
  assert.equal(parseMaxToolRounds('abc'), null);
});

test('values are rounded and clamped to 5..200', () => {
  assert.equal(parseMaxToolRounds('60'), 60);
  assert.equal(parseMaxToolRounds('12.6'), 13);
  assert.equal(parseMaxToolRounds('1'), 5);
  assert.equal(parseMaxToolRounds('5000'), 200);
});
