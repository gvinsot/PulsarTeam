import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AGENT_TYPE_SELECT_ORDER,
  AGENT_TYPE_LABELS,
  normalizeAgentType,
  parseDisabledAgentTypes,
  serializeDisabledAgentTypes,
} from '../agentTypes.ts';

test('Gemini is selectable and follows the admin enable/disable setting', () => {
  assert.ok(AGENT_TYPE_SELECT_ORDER.includes('gemini'));
  assert.equal(AGENT_TYPE_LABELS.gemini, 'Gemini CLI');
  assert.equal(normalizeAgentType('Gemini'), 'gemini');
  assert.equal(serializeDisabledAgentTypes(parseDisabledAgentTypes('gemini')), 'gemini');
});
