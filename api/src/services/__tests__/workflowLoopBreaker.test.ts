// ── Workflow loop breaker ────────────────────────────────────────────────────
//
// Regression tests for the 2027-01-01 incident: an agent without a usable
// workspace put its card back in "todo", whose on_enter sent it straight back to
// "in_progress" — 1,200 laps before someone noticed.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LOOP_WINDOW_MS,
  MAX_AUTOMATIC_ENTRIES,
  countAutomaticEntries,
  workflowLoopError,
} from '../workflow/loopBreaker.js';
import type { TaskHistoryEntry } from '../database/tasks.js';

const NOW = Date.parse('2027-01-01T18:00:00.000Z');
const options = { agentNames: new Set(['News Reporter']), nowMs: NOW };

const move = (from: string, status: string, by: string, secondsAgo: number): TaskHistoryEntry => ({
  from,
  status,
  by,
  at: new Date(NOW - secondsAgo * 1000).toISOString(),
});

/** `count` laps of the incident, `lapSeconds` apart, the latest one now. */
function laps(count: number, lapSeconds = 16): TaskHistoryEntry[] {
  const history: TaskHistoryEntry[] = [];
  for (let i = count - 1; i >= 0; i--) {
    history.push(move('in_progress', 'todo', 'News Reporter', i * lapSeconds + 1));
    history.push(move('todo', 'in_progress', 'workflow', i * lapSeconds));
  }
  return history;
}

test('the limit itself is tolerated, one more lap is a loop', () => {
  assert.equal(workflowLoopError(laps(MAX_AUTOMATIC_ENTRIES), 'in_progress', options), null);
  const error = workflowLoopError(laps(MAX_AUTOMATIC_ENTRIES + 1), 'in_progress', options);
  assert.match(error || '', /Workflow loop stopped: this task entered "in_progress" 6 times/);
});

test('slow laps are not a loop: each one did real work', () => {
  const lapSeconds = LOOP_WINDOW_MS / 1000 / MAX_AUTOMATIC_ENTRIES + 60;
  assert.equal(workflowLoopError(laps(50, lapSeconds), 'in_progress', options), null);
});

test('moves through other columns do not add up', () => {
  const history = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((column, i, all) =>
    move(i ? all[i - 1] : 'backlog', column, 'workflow', all.length - i)
  );
  assert.equal(countAutomaticEntries(history, 'h', options), 1);
});

test('a human move, a Stop or a recovery from error restarts the count', () => {
  const before = laps(20).map(entry => ({
    ...entry,
    at: new Date(Date.parse(entry.at || '') - 60_000).toISOString(),
  }));
  const interventions: TaskHistoryEntry[] = [
    move('in_progress', 'todo', 'gildas', 30),
    { type: 'stopped', status: 'in_progress', by: 'gildas', at: move('', '', '', 30).at },
    move('error', 'in_progress', 'News Reporter', 30),
  ];
  for (const intervention of interventions) {
    const history = [...before, intervention, move('todo', 'in_progress', 'workflow', 10)];
    assert.equal(countAutomaticEntries(history, 'in_progress', options), 1);
  }
});

test('edits, errors and execution logs neither count nor hide the loop', () => {
  const history = laps(6).flatMap(entry => [
    entry,
    { ...entry, from: undefined, type: 'edit' },
    { ...entry, from: 'in_progress', status: 'error', type: 'error' },
    { ...entry, from: undefined, type: 'execution' },
  ]);
  assert.equal(countAutomaticEntries(history, 'in_progress', options), 6);
});

test('a task without history is never a loop', () => {
  assert.equal(workflowLoopError(null, 'todo', options), null);
  assert.equal(workflowLoopError([], 'todo', options), null);
});
