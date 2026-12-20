import test from 'node:test';
import assert from 'node:assert/strict';
import { api } from '../../api';

test('plugin settings preserve explicit eager, board inheritance and unpinning on the wire', async t => {
  const calls: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push([init.method, url, JSON.parse(String(init.body))]);
    return Response.json({});
  });

  await api.updateBoard('b', { skillLoading: 'lazy' });
  await api.updateAgent('a', { skillLoading: 'eager' });
  await api.updateAgent('a', { skillLoading: null });
  await api.updatePlugin('p', { pinned: false });

  assert.deepEqual(calls, [
    ['PUT', '/api/boards/b', { skillLoading: 'lazy' }],
    ['PUT', '/api/agents/a', { skillLoading: 'eager' }],
    ['PUT', '/api/agents/a', { skillLoading: null }],
    ['PUT', '/api/plugins/p', { pinned: false }],
  ]);
});
