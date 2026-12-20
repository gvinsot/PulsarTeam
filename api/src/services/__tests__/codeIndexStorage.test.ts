/**
 * Code Index deployment failures: an unwritable storage root (the production
 * image runs as uid 10001 and could not create /app/.data, so every
 * ensure_indexed call failed with EACCES), folders that only exist on runners,
 * and the default allowed roots, which must never include the filesystem root.
 */
import assert from 'node:assert/strict';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import test from 'node:test';
import { CodeIndexService, defaultAllowedRoots } from '../codeIndexService.js';
import { InMemoryVectorStore } from '../codeSearch/vectorStore.js';

async function withTempDir(run: (dir: string) => Promise<void>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-index-storage-'));
  try {
    await run(dir);
  } finally {
    await fs.chmod(dir, 0o700).catch(() => {});
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function makeService(tempDir: string, storageRoot: string) {
  return new CodeIndexService({
    storageRoot,
    allowedRoots: [tempDir],
    vectorStoreFactory: async () => new InMemoryVectorStore(),
  });
}

test('defaultAllowedRoots never allows the filesystem root', () => {
  // Production image: WORKDIR /app, whose parent is "/".
  assert.deepEqual(defaultAllowedRoots('/app'), ['/app']);
  assert.deepEqual(defaultAllowedRoots('/'), ['/']);
  // Dev: running from api/ keeps the repo root reachable.
  assert.deepEqual(defaultAllowedRoots('/work/PulsarTeam/api'), [
    '/work/PulsarTeam/api',
    '/work/PulsarTeam',
  ]);
});

test('an unwritable storage root fails with an actionable message', async t => {
  if (process.getuid?.() === 0) {
    t.skip('root bypasses directory permissions');
    return;
  }
  await withTempDir(async tempDir => {
    const readOnly = path.join(tempDir, 'read-only');
    await fs.mkdir(readOnly);
    await fs.chmod(readOnly, 0o500);
    const service = makeService(tempDir, path.join(readOnly, '.data', 'code-index'));

    await assert.rejects(service.listRepos(), (error: Error) => {
      assert.match(error.message, /is not writable by the API process \(EACCES\)/);
      assert.match(error.message, /CODE_SEARCH_INDEX_ROOT/);
      return true;
    });
  });
});

test('ensure_indexed on a folder missing from the API host says to fall back to shell search', async () => {
  await withTempDir(async tempDir => {
    const storageRoot = path.join(tempDir, '.index-data');
    const service = makeService(tempDir, storageRoot);
    const missing = path.join(tempDir, 'projects', 'PulsarTeam');

    for (const call of [
      () => service.ensureIndexed({ folderPath: missing, repoName: 'PulsarTeam' }),
      () => service.indexFolder({ folderPath: missing }),
    ]) {
      await assert.rejects(call(), (error: Error) => {
        assert.match(error.message, /does not exist on the Code Index server/);
        assert.match(error.message, /use shell search/);
        return true;
      });
    }
    // The folder check runs before the storage root is touched.
    await assert.rejects(fs.access(storageRoot));
  });
});

test('ensure_indexed indexes a folder once the storage root is writable', async () => {
  await withTempDir(async tempDir => {
    const repoDir = path.join(tempDir, 'repo');
    await fs.mkdir(repoDir);
    await fs.writeFile(path.join(repoDir, 'main.ts'), 'export function main() {}\n');
    const service = makeService(tempDir, path.join(tempDir, 'home', '.cache', 'code-index'));

    const first = await service.ensureIndexed({ folderPath: repoDir, repoName: 'repo' });
    assert.equal(first.action, 'indexed');
    const second = await service.ensureIndexed({ folderPath: repoDir, repoName: 'repo' });
    assert.equal(second.action, 'fresh');
    assert.equal(second.repoId, first.repoId);
  });
});
