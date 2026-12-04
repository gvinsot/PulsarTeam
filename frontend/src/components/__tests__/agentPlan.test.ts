import { test } from 'node:test';
import assert from 'node:assert/strict';

import { summarizeAgentPlan } from '../agentPlan.ts';

test('no plan, or an empty (cleared) plan, renders nothing', () => {
  assert.equal(summarizeAgentPlan(undefined), null);
  assert.equal(summarizeAgentPlan(null), null);
  assert.equal(summarizeAgentPlan({ taskId: 't1', items: [], updatedAt: null }), null);
});

test('progress counts done steps and names the step in progress', () => {
  const summary = summarizeAgentPlan({
    taskId: 't1',
    updatedAt: '2026-12-04T10:00:00Z',
    items: [
      { content: 'Read code', status: 'done' },
      { content: 'Write tool', status: 'in_progress' },
      { content: 'Add tests', status: 'pending' },
    ],
  });
  assert.deepEqual(summary, {
    done: 1,
    total: 3,
    current: 'Write tool',
    checklist: '✓ Read code\n▸ Write tool\n· Add tests',
  });
});

test('falls back to the first pending step, and to null when all are done', () => {
  const pending = summarizeAgentPlan({
    taskId: null,
    updatedAt: null,
    items: [
      { content: 'A', status: 'done' },
      { content: 'B', status: 'pending' },
    ],
  });
  assert.equal(pending?.current, 'B');
  const finished = summarizeAgentPlan({
    taskId: null,
    updatedAt: null,
    items: [{ content: 'A', status: 'done' }],
  });
  assert.equal(finished?.current, null);
  assert.equal(finished?.done, 1);
});
