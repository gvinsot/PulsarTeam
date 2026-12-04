import test from 'node:test';
import assert from 'node:assert/strict';
import { reasoningEfforts, isReasoningEffort } from '../reasoningEffort.ts';

test('effort picker accepts explicit no-reasoning and refuses unknown values', () => {
  assert.equal(isReasoningEffort('none'), true);
  for (const value of reasoningEfforts) assert.equal(isReasoningEffort(value), true);
  for (const value of ['', 'default', 'invalid', 'HIGH'])
    assert.equal(isReasoningEffort(value), false);
});
