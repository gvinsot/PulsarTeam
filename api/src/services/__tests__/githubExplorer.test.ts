import test, { mock, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createRouteHarness, harnessUser } from './helpers/routeHarness.js';

const db = await import('../database.js');
mock.module('../database.js', {
  namedExports: {
    ...db,
    getBoardById: async () => ({ user_id: 'user-A' }),
    getBoardShare: async () => null,
    getOAuthToken: (_provider: string, _scope: string, board: string) =>
      board === 'disconnected' ? null : { accessToken: 'test-' + board },
  },
});
const { projectRoutes } = await import('../../routes/projects.js');
const app = createRouteHarness(projectRoutes(null as never, null as never, null as never));
const sha = 'a'.repeat(40);
const path = '/github-blob/org/repo/' + sha;

function mockGitHub(t: TestContext, respond: (url: string, headers: Headers) => Response) {
  const request = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input: string, init?: RequestInit) => {
    if (input.startsWith('http://127.0.0.1:')) return request(input, init);
    return Promise.resolve(respond(input, new Headers(init?.headers)));
  });
}

test('Explorer reads a nested file by tree SHA and checks board access even on cache hits', async t => {
  const calls: string[] = [];
  mockGitHub(t, (url, headers) => {
    if (url.endsWith('/git/trees/main?recursive=1')) {
      return Response.json({ tree: [{ path: 'devops/docker-compose.pre.sh', type: 'blob', sha }] });
    }
    assert.equal(url, 'https://api.github.com/repos/org/repo/git/blobs/' + sha);
    assert.equal(headers.get('accept'), 'application/vnd.github.raw+json');
    const auth = headers.get('authorization') || '';
    calls.push(auth);
    return new Response('#!/bin/sh\necho "prêt"\n');
  });
  const tree = await (await app.get('/github-tree/org/repo/main?boardId=one')).json();
  assert.equal(tree.tree[0].sha, sha);
  for (const board of ['one', 'one', 'two']) {
    const response = await app.get(path + '?boardId=' + board);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      content: '#!/bin/sh\necho "prêt"\n',
      isBinary: false,
    });
  }
  const other = app.as(harnessUser({ userId: 'user-B' }));
  assert.equal((await other.get(path + '?boardId=one')).status, 403);
  assert.equal((await app.get(path + '?boardId=disconnected')).status, 400);
  assert.deepEqual(calls, ['Bearer test-one', 'Bearer test-two']);
});

test('Explorer previews files from SHA-256 repositories', async t => {
  const sha256 = 'b'.repeat(64);
  mockGitHub(t, url => {
    assert.equal(url, 'https://api.github.com/repos/org/repo/git/blobs/' + sha256);
    return new Response('hello');
  });
  const response = await app.get('/github-blob/org/repo/' + sha256 + '?boardId=one');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { content: 'hello', isBinary: false });
});

test('invalid repository and blob identifiers never reach GitHub', async t => {
  let calls = 0;
  mockGitHub(t, () => {
    calls++;
    return new Response('');
  });
  for (const target of [
    '/github-blob/org/repo/README.md',
    '/github-blob/org/repo/' + 'a'.repeat(39),
    '/github-blob/org/repo/' + 'a'.repeat(50),
    '/github-blob/org/repo/' + 'a'.repeat(65),
    '/github-blob/org%2Frepo/other/' + sha,
  ]) {
    assert.equal((await app.get(target + '?boardId=one')).status, 400);
  }
  assert.equal(calls, 0);
});

test('empty text stays readable and binary or oversized blobs use the download link', async t => {
  const files = ['', 'abc\0binary', 'x'.repeat(1024 * 1024 + 1)];
  mockGitHub(t, () => new Response(files.shift()));
  for (const board of ['empty', 'binary', 'large']) {
    const response = await app.get(path + '?boardId=' + board);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      content: board === 'empty' ? '' : null,
      isBinary: board !== 'empty',
    });
  }
});
