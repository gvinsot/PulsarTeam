import test from 'node:test';
import assert from 'node:assert/strict';
import { api } from '../../api';

test('Explorer requests only the blob ID regardless of filename, folder depth or branch', async t => {
  const sha = 'b'.repeat(40);
  const urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    urls.push(url);
    return Response.json({ content: 'hello', isBinary: false });
  });
  for (const path of [
    'README.md',
    'devops/docker-compose.pre.sh',
    'devops/docker-compose.swarm.yml',
    'a/b/é #?%.txt',
  ]) {
    const file = await api.getGitHubFile(
      'org',
      'repo',
      'feature/test',
      { type: 'blob', path, sha, size: 5 },
      'board 1'
    );
    assert.equal(file.content, 'hello');
    assert.equal(urls.at(-1), '/api/projects/github-blob/org/repo/' + sha + '?boardId=board+1');
    const location = 'feature/test/' + path.split('/').map(encodeURIComponent).join('/');
    assert.equal(file.htmlUrl, 'https://github.com/org/repo/blob/' + location);
    assert.equal(file.downloadUrl, 'https://github.com/org/repo/raw/' + location);
  }
});

test('submodule commits still use the path-based lookup', async t => {
  let requested = '';
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    requested = url;
    return Response.json({ content: null, isBinary: false });
  });
  await api.getGitHubFile(
    'org',
    'repo',
    'main',
    { type: 'commit', path: 'vendor/lib #1', sha: 'a'.repeat(40), size: 0 },
    'board'
  );
  assert.equal(
    requested,
    '/api/projects/github-file/org/repo/main/vendor/lib%20%231?boardId=board'
  );
});
