import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blockersByTask, parentLinks, parentUpdates } from '../taskDependencies.ts';
import type { TaskDependency, TaskSocketPayload } from '../../../types';

const columns = ['backlog', 'refine', 'execute', 'done'].map(id => ({ id }));
const dep = (
  taskId: string,
  requiredStatus = 'execute',
  appliesTo: string | null = null
): TaskDependency => ({ taskId, requiredStatus, appliesTo });
const card = (id: string, status: string, dependencies: TaskDependency[] = []) =>
  ({ id, status, dependencies }) as TaskSocketPayload;
const blocked = (...tasks: TaskSocketPayload[]) => [...blockersByTask(tasks, columns).keys()];

test('a card is blocked until its dependency reaches the required step or a later one', () => {
  assert.deepEqual(blocked(card('a', 'refine', [dep('b')]), card('b', 'refine')), ['a']);
  assert.deepEqual(blocked(card('a', 'refine', [dep('b')]), card('b', 'error')), ['a']);
  assert.deepEqual(blocked(card('a', 'refine', [dep('b')]), card('b', 'execute')), []);
  assert.deepEqual(blocked(card('a', 'refine', [dep('b')]), card('b', 'done')), []);
});

test('a dependency only blocks at the step it applies to', () => {
  const deps = [dep('b', 'done', 'execute')];
  assert.deepEqual(blocked(card('a', 'refine', deps), card('b', 'refine')), []);
  assert.deepEqual(blocked(card('a', 'execute', deps), card('b', 'refine')), ['a']);
});

test('a finished card and a missing dependency never show as blocked', () => {
  assert.deepEqual(blocked(card('a', 'done', [dep('b')]), card('b', 'backlog')), []);
  assert.deepEqual(blocked(card('a', 'refine', [dep('gone')])), []);
});

test('parents are read from and written to the tasks that depend on this one', () => {
  const tasks = [
    card('me', 'backlog'),
    card('p1', 'backlog', [dep('me'), dep('x'), dep('gone')]),
    card('p2', 'backlog'),
    card('x', 'backlog'),
  ];
  assert.deepEqual(parentLinks('me', tasks), [dep('p1')]);
  assert.deepEqual(parentUpdates('me', [dep('p1')], tasks), []);
  assert.deepEqual(parentUpdates('me', [dep('p2', 'done', 'execute')], tasks), [
    { id: 'p1', dependencies: [dep('x')] },
    { id: 'p2', dependencies: [dep('me', 'done', 'execute')] },
  ]);
});
