import test from 'node:test';
import assert from 'node:assert/strict';

import { RunnerExecutionProvider, FS_CAPABILITY } from '../execution/runnerExecutionProvider.js';
import { FsError, applyEdit } from '../execution/fsErrors.js';

// ─── Native runner file API (/fs/*) with shell fallback (ADR lot 4 §13) ─────

interface Call {
  url: string;
  body: Record<string, unknown> | null;
}

type Handler = (url: string, body: Record<string, unknown> | null) => Response;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function withFetch(handler: Handler, fn: (calls: Call[]) => Promise<void>) {
  const original = globalThis.fetch;
  const calls: Call[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    calls.push({ url, body });
    return handler(url, body);
  }) as typeof fetch;
  try {
    await fn(calls);
  } finally {
    globalThis.fetch = original;
  }
}

function provider() {
  return new RunnerExecutionProvider({ baseUrl: 'http://runner', apiKey: 'k' });
}

const healthWithFs = () => json(200, { status: 'healthy', capabilities: [FS_CAPABILITY] });

test('uses /fs/read when the runner advertises the capability; probes /health once', async () => {
  await withFetch(
    url => {
      if (url.endsWith('/health')) return healthWithFs();
      return json(200, { ok: true, content: 'héllo', encoding: 'utf-8', size: 6 });
    },
    async calls => {
      const p = provider();
      const path = `dir with spaces/it's "q" — 日本.txt`;
      assert.equal(await p.readFile('a1', path), 'héllo');
      assert.equal(await p.readFile('a1', path), 'héllo');
      assert.deepEqual(
        calls.map(c => c.url),
        ['http://runner/health', 'http://runner/fs/read', 'http://runner/fs/read']
      );
      // The path travels as JSON, never through a shell string.
      assert.equal(calls[1].body?.path, path);
    }
  );
});

test('typed runner errors become FsError with the same code', async () => {
  await withFetch(
    url => {
      if (url.endsWith('/health')) return healthWithFs();
      if (url.endsWith('/fs/read')) {
        return json(403, {
          ok: false,
          error: { code: 'PATH_FORBIDDEN', message: 'path escapes the workspace: ../x' },
        });
      }
      return json(422, {
        ok: false,
        error: { code: 'AMBIGUOUS_MATCH', message: 'occurs 2 times', occurrences: 2 },
      });
    },
    async () => {
      const p = provider();
      await assert.rejects(
        p.readFile('a1', '../x'),
        (e: unknown) => e instanceof FsError && e.code === 'PATH_FORBIDDEN'
      );
      await assert.rejects(
        p.editFile('a1', 'f.ts', 'a', 'b'),
        (e: unknown) =>
          e instanceof FsError && e.code === 'AMBIGUOUS_MATCH' && e.details.occurrences === 2
      );
    }
  );
});

test('editFile goes to /fs/edit and returns the runner diff', async () => {
  await withFetch(
    url => {
      if (url.endsWith('/health')) return healthWithFs();
      return json(200, { ok: true, path: 'f.ts', replacements: 2, diff: '-a\n+b\n' });
    },
    async calls => {
      const res = await provider().editFile('a1', 'f.ts', 'a', 'b', true);
      assert.deepEqual(res, { path: 'f.ts', replacements: 2, diff: '-a\n+b\n' });
      assert.deepEqual(calls[1].body, {
        path: 'f.ts',
        old_string: 'a',
        new_string: 'b',
        replace_all: true,
      });
    }
  );
});

test('falls back to /exec-shell when the runner lacks the capability', async () => {
  await withFetch(
    url => {
      if (url.endsWith('/health')) return json(200, { status: 'healthy' });
      return json(200, { status: 'success', output: 'from-shell' });
    },
    async calls => {
      const p = provider();
      assert.equal(await p.readFile('a1', "it's.txt"), 'from-shell');
      assert.equal(calls[1].url, 'http://runner/exec-shell');
      assert.equal(calls[1].body?.command, `cat 'it'"'"'s.txt'`);
    }
  );
});

test('a 404 without a typed body (older runner) disables the API and falls back', async () => {
  await withFetch(
    url => {
      if (url.endsWith('/health')) return healthWithFs();
      if (url.includes('/fs/')) return new Response('Not Found', { status: 404 });
      return json(200, { status: 'success', output: 'a/\n' });
    },
    async calls => {
      const p = provider();
      assert.equal(await p.listDir('a1', '.'), 'a/\n');
      assert.equal(await p.listDir('a1', '.'), 'a/\n');
      assert.deepEqual(
        calls.map(c => c.url.replace('http://runner', '')),
        ['/health', '/fs/list', '/exec-shell', '/exec-shell']
      );
    }
  );
});

test('NO_WORKSPACE falls back to the shell path', async () => {
  await withFetch(
    url => {
      if (url.endsWith('/health')) return healthWithFs();
      if (url.includes('/fs/')) {
        return json(409, { ok: false, error: { code: 'NO_WORKSPACE', message: 'none' } });
      }
      return json(200, { status: 'success', output: './x:1:hit\n' });
    },
    async () => {
      assert.deepEqual(await provider().searchFiles('a1', '*.ts', 'hit'), {
        text: './x:1:hit\n',
        truncated: false,
      });
    }
  );
});

test('RUNNER_NATIVE_FS=0 forces the shell path without probing', async () => {
  const prev = process.env.RUNNER_NATIVE_FS;
  process.env.RUNNER_NATIVE_FS = '0';
  try {
    await withFetch(
      () => json(200, { status: 'success', output: '' }),
      async calls => {
        await provider().writeFile('a1', 'a b/c.txt', 'x');
        assert.ok(calls.every(c => c.url.endsWith('/exec-shell')));
      }
    );
  } finally {
    if (prev === undefined) delete process.env.RUNNER_NATIVE_FS;
    else process.env.RUNNER_NATIVE_FS = prev;
  }
});

test('applyEdit (API-side fallback) mirrors the runner contract', () => {
  assert.deepEqual(applyEdit('foo bar', 'bar', 'baz', false, 'f'), {
    content: 'foo baz',
    replacements: 1,
  });
  assert.deepEqual(applyEdit('a a', 'a', 'b', true, 'f'), { content: 'b b', replacements: 2 });
  assert.equal(applyEdit('x\r\ny\r\n', 'x\ny', 'p\nq', false, 'f').content, 'p\r\nq\r\n');
  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return e instanceof FsError ? e.code : 'other';
    }
    return 'none';
  };
  assert.equal(
    code(() => applyEdit('abc', 'z', 'y', false, 'f')),
    'NO_MATCH'
  );
  assert.equal(
    code(() => applyEdit('a a', 'a', 'y', false, 'f')),
    'AMBIGUOUS_MATCH'
  );
  assert.equal(
    code(() => applyEdit('a', '', 'y', false, 'f')),
    'INVALID_ARGUMENT'
  );
  assert.equal(
    code(() => applyEdit('a\0', 'a', 'y', false, 'f')),
    'BINARY'
  );
});
