import assert from 'node:assert/strict';
import test from 'node:test';
import { dashboardRoute, openTaskAgent } from '../dashboardNavigation.ts';

for (const hash of ['', '#tasks']) {
  test(`opening an assignee from ${hash || 'the default board'} preserves the board for Back`, () => {
    const entries = [{ hash, state: null as unknown }];
    const history = {
      pushState(state: unknown, _title: string, url?: string | URL | null) {
        entries.push({ hash: String(url), state });
      },
    };
    const chat = openTaskAgent(history, 'agent-1');
    assert.deepEqual(chat, { view: 'agents', taskAgentId: 'agent-1' });
    assert.equal(entries.length, 2);
    assert.deepEqual(dashboardRoute(entries[1].hash, entries[1].state), chat);
    assert.deepEqual(dashboardRoute(entries[0].hash, entries[0].state), {
      view: 'tasks',
      taskAgentId: null,
    });
  });
}

test('ordinary navigation has no task chat to return from', () => {
  assert.deepEqual(dashboardRoute('#agents', null), { view: 'agents', taskAgentId: null });
  assert.deepEqual(dashboardRoute('#budget', { taskAgentId: 'old' }), {
    view: 'analytics',
    taskAgentId: null,
  });
  assert.equal(dashboardRoute('#unrelated', null), null);
});
