import { asManager } from './helpers/fakeManager.js';
import test from 'node:test';
import assert from 'node:assert/strict';

import { executeTool } from '../agentTools.js';
import {
  RunnerExecutionProvider,
  FS_CAPABILITY,
  FS_READ_LINES_CAPABILITY,
} from '../execution/runnerExecutionProvider.js';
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

const healthWithLines = () =>
  json(200, { capabilities: [FS_CAPABILITY, FS_READ_LINES_CAPABILITY] });

function readyRunner() {
  const p = provider();
  p._agents.set('a1', { project: 'org/repo', ready: true });
  return p;
}

test('read_file sends the requested lines, preserving numbering, size and default truncation', async () => {
  await withFetch(
    (url, body) => {
      if (url.endsWith('/health')) return healthWithLines();
      if (body?.start_line === 501) return json(200, { content: 'last\n', total_lines: 501 });
      if (body?.start_line === 510) return json(200, { content: '', total_lines: 501 });
      if (body?.end_line === 500)
        return json(200, { content: 'x\n'.repeat(500), total_lines: 501, utf16_length: 1005 });
      return json(200, { content: 'raw full text' });
    },
    async calls => {
      const p = readyRunner();
      const run = (...args: string[]) =>
        executeTool('read_file', ['f', ...args], 'org/repo', p, 'a1');
      const first = await run();
      assert.match(first.result ?? '', /TRUNCATED: showing lines 1-500 of 501/);
      assert.deepEqual(first.meta, { path: 'f', size: 1005, lines: 501, truncated: true });
      const last = await run('501', '510');
      assert.equal(last.result, '   501\tlast');
      assert.deepEqual(last.meta, { path: 'f', startLine: 501, endLine: 501, totalLines: 501 });
      assert.match((await run('510')).result ?? '', /past the end of the file \(501 lines\)/);
      assert.equal(await p.readFile('a1', 'f'), 'raw full text');
      assert.deepEqual(
        calls.slice(1).map(c => c.body),
        [
          { path: 'f', start_line: 1, end_line: 500 },
          { path: 'f', start_line: 501, end_line: 510 },
          { path: 'f', start_line: 510 },
          { path: 'f' },
        ]
      );
    }
  );
});

test('legacy runners still select ranges locally, with native fs or shell', async () => {
  for (const native of [true, false]) {
    await withFetch(
      url => {
        if (url.endsWith('/health')) return native ? healthWithFs() : json(200, {});
        return json(200, { content: 'a\nb\nc', status: 'success', output: 'a\nb\nc' });
      },
      async calls => {
        const p = readyRunner();
        const reader = p.createTextReader('a1');
        const results = await Promise.all(
          ['x', 'y'].map(path => executeTool('read_file', [path, '2', '2'], null, p, 'a1', reader))
        );
        assert.deepEqual(
          results.map(r => r.result),
          ['     2\tb', '     2\tb']
        );
        assert.deepEqual(
          calls.slice(1).map(c => new URL(c.url).pathname),
          Array(2).fill(native ? '/fs/read' : '/exec-shell')
        );
        if (native) assert.deepEqual(calls[1].body, { path: 'x' });
      }
    );
  }
});

test('one tool batch preserves permissions, errors and write barriers, retrying only large files', async () => {
  const { toolsMethods } = await import('../agentManager/tools.js');
  const p = readyRunner();
  const manager = {
    agents: new Map([
      [
        'a1',
        {
          id: 'a1',
          project: 'org/repo',
          name: 'Sandbox',
          toolHooks: {
            enabled: true,
            rules: [
              {
                id: 'block',
                enabled: true,
                name: 'deny',
                action: 'block',
                pattern: 'secret',
                tools: ['read_file'],
              },
            ],
          },
        },
      ],
    ]),
    resolveLlmConfig: () => ({}),
    executionManager: Object.assign(p, { bindAgent: () => {}, ensureProject: async () => {} }),
    scheduleCodeIndexUpdate: () => {},
    _emit: () => {},
  };
  const read = (path: string) => ({
    id: path,
    name: 'read_file',
    arguments: { path, start_line: 3, end_line: 3 },
  });
  const calls = [
    read('a'),
    read('secret'),
    read('private'),
    read('big'),
    { id: 'write', name: 'write_file', arguments: { path: 'b', content: 'written' } },
    read('b'),
    read('c'),
  ];
  const line = (content: string) => ({ ok: true, content, total_lines: 3 });
  await withFetch(
    (url, body) => {
      if (url.endsWith('/health')) return healthWithLines();
      if (url.endsWith('/fs/write')) return json(200, { ok: true });
      if (url.endsWith('/fs/read')) return json(200, line('big'));
      const results =
        Array.isArray(body?.reads) && body.reads.length === 3
          ? [
              line('a'),
              { ok: false, error: { code: 'PATH_FORBIDDEN', message: 'private' } },
              { ok: false, error: { code: 'TOO_LARGE' } },
            ]
          : [line('written'), line('c')];
      return json(200, { results });
    },
    async sent => {
      const results = await toolsMethods._processToolCalls.call(
        asManager(manager),
        'a1',
        calls,
        null
      );
      assert.deepEqual(
        results.map(r => r.toolCallId),
        calls.map(c => c.id)
      );
      assert.deepEqual(
        results.map(r => r.success),
        [true, false, false, true, true, true, true]
      );
      assert.match(results[2].error, /PATH_FORBIDDEN/);
      assert.equal(results[3].result, '     3\tbig');
      assert.equal(results[5].result, '     3\twritten');
      assert.deepEqual(
        sent.map(c => new URL(c.url).pathname),
        ['/health', '/fs/read-many', '/fs/read', '/fs/write', '/fs/read-many']
      );
      assert.deepEqual(
        sent[1].body?.reads,
        ['a', 'private', 'big'].map(path => read(path).arguments)
      );
      assert.deepEqual(sent[2].body, read('big').arguments);
      assert.deepEqual(
        sent[4].body?.reads,
        ['b', 'c'].map(path => read(path).arguments)
      );
    }
  );
});

test('batch size is capped, and a denied batch never falls back to shell', async () => {
  await withFetch(
    url =>
      url.endsWith('/health')
        ? healthWithLines()
        : json(403, { ok: false, error: { code: 'PERMISSION_DENIED', message: 'denied' } }),
    async calls => {
      const reader = readyRunner().createTextReader('a1');
      const results = await Promise.allSettled(
        Array.from({ length: 8 }, (_, i) => reader({ path: String(i), start_line: 1 }))
      );
      assert.ok(
        results.every(
          r =>
            r.status === 'rejected' &&
            r.reason instanceof FsError &&
            r.reason.code === 'PERMISSION_DENIED'
        )
      );
      assert.deepEqual(
        calls.slice(1).map(c => (Array.isArray(c.body?.reads) ? c.body.reads.length : 0)),
        [6, 2]
      );
    }
  );
});

test('rolling downgrade retries a missing batch route via plain fs/v1 reads', async () => {
  await withFetch(
    url => {
      if (url.endsWith('/health')) return healthWithLines();
      if (url.endsWith('/fs/read-many')) return new Response('Not Found', { status: 404 });
      return json(200, { content: 'one\ntwo' });
    },
    async calls => {
      const p = readyRunner();
      const reader = p.createTextReader('a1');
      const results = await Promise.all(
        ['x', 'y'].map(path => executeTool('read_file', [path, '2'], null, p, 'a1', reader))
      );
      assert.deepEqual(
        results.map(r => r.result),
        ['     2\ttwo', '     2\ttwo']
      );
      assert.deepEqual(
        calls.slice(2).map(c => c.body),
        [{ path: 'x' }, { path: 'y' }]
      );
    }
  );
});

test('a project switch prevents retrying a large batch item against another workspace', async () => {
  const p = readyRunner();
  await withFetch(
    url => {
      if (url.endsWith('/health')) return healthWithLines();
      p._agents.set('a1', { project: 'org/other', ready: true });
      return json(200, {
        results: [
          { ok: true, content: 'small', total_lines: 1 },
          { ok: false, error: { code: 'TOO_LARGE' } },
        ],
      });
    },
    async calls => {
      const read = p.createTextReader('a1');
      const small = read({ path: 'small', start_line: 1 });
      const big = read({ path: 'big', start_line: 1 });
      await assert.rejects(big, /Project changed/);
      assert.equal((await small).content, 'small');
      assert.equal(calls.length, 2);
    }
  );
});

test('a tool without a workspace names the cause, until a preparation succeeds', async () => {
  const token = 'ghp_' + 'a'.repeat(36);
  let failure: string | null =
    `git clone failed (exit=128): https://x:${token}@github.com/o/r\n` +
    "fatal: could not read Username for 'https://github.com': terminal prompts disabled";
  await withFetch(
    url => {
      if (url.endsWith('/projects/ensure')) {
        return json(200, failure ? { status: 'error', error: failure } : { status: 'success' });
      }
      return json(200, { status: 'healthy' });
    },
    async () => {
      const p = provider();
      const git = 'https://github.com/o/r.git';
      await assert.rejects(p.ensureProject('a1', 'o/r', git));

      const res = await executeTool('list_dir', ['.'], 'o/r', p, 'a1');
      assert.equal(res.success, false);
      assert.match(res.error || '', /Execution environment is not available/);
      assert.match(res.error || '', /GitHub must be connected \(or reconnected\)/);
      assert.match(res.error || '', /could not read Username/);
      assert.doesNotMatch(res.error || '', new RegExp(token));

      failure = null;
      await p.ensureProject('a1', 'o/r', git);
      assert.equal(p.getPreparationError('a1'), null);
    }
  );
});
