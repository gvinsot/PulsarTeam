import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRecurrence, buildTemplateUpdate } from '../taskConstants.ts';

const template = {
  text: 'Original instructions',
  recurrence: {
    enabled: true,
    period: 'custom',
    intervalMinutes: 45,
    historyRetentionDays: 7,
    originalStatus: 'backlog',
    lastResetAt: '2026-12-01T12:00:00Z',
  },
};
const schedule = buildRecurrence('custom', 45, 7);

test('editing or clearing a recurring description leaves the schedule untouched', () => {
  for (const description of ['First line\n  - second line', '']) {
    assert.deepEqual(buildTemplateUpdate(template, description, schedule), { description });
  }
});

test('schedule edits only send the description if it also changed', () => {
  const recurrence = buildRecurrence('daily', 45, 7, 2, 'spawn');
  assert.deepEqual(buildTemplateUpdate(template, template.text, recurrence), { recurrence });
  assert.deepEqual(buildTemplateUpdate(template, 'New instructions', recurrence), {
    description: 'New instructions',
    recurrence,
  });
  assert.deepEqual(buildTemplateUpdate(template, template.text, schedule), {});
});
