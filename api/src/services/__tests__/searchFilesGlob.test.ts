// search_files v2 + glob (ADR docs/adr-sandbox-agentic-loop-2026-11-06.md, P7 /
// Lot 3 §7): ripgrep first, grep/find fallback, node_modules excluded, empty
// pattern accepted, options forwarded and clamped, truncation reported.
//
// The shell fallback is exercised for real: the mocked runner runs the posted
// command with bash in a temp project, once with a PATH that has no `rg`
// (grep/find path) and once with rg (skipped when the machine has none; set
// RG_BIN to point at one). That fallback targets the runner image (Debian:
// bash, GNU grep/find). The API test image is Alpine (busybox, no bash), so
// there these cases are skipped with a reason instead of failing.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  accessSync,
  constants,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { executeTool } from '../agentTools.js';
import {
  ExecutionProvider,
  type GlobOptions,
  type GlobResult,
  type SearchFilesOptions,
  type SearchFilesResult,
} from '../execution/executionProvider.js';
import { FS_CAPABILITY, RunnerExecutionProvider } from '../execution/runnerExecutionProvider.js';
import { NATIVE_TOOL_DEFINITIONS, toExecutionToolCall } from '../nativeTools.js';

// ─── helpers ────────────────────────────────────────────────────────────────

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

type Handler = (url: string, body: Record<string, unknown> | null) => Response;

async function withFetch(
  handler: Handler,
  fn: (bodies: Record<string, unknown>[]) => Promise<void>
) {
  const original = globalThis.fetch;
  const bodies: Record<string, unknown>[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    if (body) bodies.push(body);
    return handler(String(input), body);
  }) as typeof fetch;
  try {
    await fn(bodies);
  } finally {
    globalThis.fetch = original;
  }
}

const provider = () => new RunnerExecutionProvider({ baseUrl: 'http://runner', apiKey: 'k' });

/** Absolute path of an executable on PATH, or null (no shell involved). */
function onPath(tool: string): string | null {
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, tool);
    try {
      if (!statSync(p).isFile()) continue;
      accessSync(p, constants.X_OK);
      return p;
    } catch {
      // not here
    }
  }
  return null;
}

/** Locate a real ripgrep binary, or null. */
function findRg(): string | null {
  return process.env.RG_BIN || onPath('rg');
}

/** `<tool> --version` mentions GNU (busybox applets do not). */
function isGnu(tool: string): boolean {
  const p = onPath(tool);
  if (!p) return false;
  const r = spawnSync(p, ['--version'], { encoding: 'utf8' });
  return r.status === 0 && /GNU/.test(r.stdout ?? '');
}

const FALLBACK_TOOLS = ['grep', 'head', 'find', 'stat', 'xargs', 'cat', 'sort'];

/** Why the shell fallback cannot run like on the runner image, or false. */
function shellSkipReason(): string | false {
  if (!onPath('bash')) return 'bash not installed (runner-image shell fallback)';
  const missing = FALLBACK_TOOLS.filter(t => !onPath(t));
  if (missing.length) return `missing ${missing.join(', ')}`;
  if (!isGnu('grep') || !isGnu('find')) return 'GNU grep/find required (busybox found)';
  return false;
}

/** A bin dir with the coreutils the fallback needs, and rg only if given. */
function makeBin(root: string, rg: string | null): string {
  const bin = join(root, `bin-${rg ? 'rg' : 'norg'}`);
  mkdirSync(bin);
  for (const tool of FALLBACK_TOOLS) {
    const p = onPath(tool);
    if (p) symlinkSync(p, join(bin, tool));
  }
  if (rg) symlinkSync(rg, join(bin, 'rg'));
  return bin;
}

function makeProject(): string {
  const root = mkdtempSync(join(tmpdir(), 'search-files-'));
  const files: Record<string, string> = {
    'proj/src/a.ts': 'one\ntwo\nneedle here\nthree\nfour\nfive\nNEEDLE again\n',
    'proj/src/b.js': 'needle\n',
    'proj/node_modules/lib/index.js': 'needle\n',
    'proj/.git/config': 'needle\n',
    'proj/docs/readme.md': 'nothing\n',
  };
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  utimesSync(join(root, 'proj/src/b.js'), 1_000_000, 1_000_000);
  return root;
}

const BASH = onPath('bash') || '/bin/bash';

/** Runner mock: no /fs capability, /exec-shell runs the command in `cwd`. */
function shellRunner(cwd: string, bin: string): Handler {
  return (url, body) => {
    if (url.endsWith('/health')) return json(200, { status: 'healthy', capabilities: [] });
    const command = String(body?.command ?? '');
    const out = execFileSync(BASH, ['-c', command], {
      cwd,
      env: { PATH: bin },
      encoding: 'utf8',
    });
    return json(200, { status: 'success', output: out });
  };
}

// ─── native runner API (/fs/grep, /fs/glob) ─────────────────────────────────

const healthWithFs = () => json(200, { status: 'healthy', capabilities: [FS_CAPABILITY] });

test('/fs/grep receives the options, clamped; empty pattern becomes *', async () => {
  await withFetch(
    url =>
      url.endsWith('/health')
        ? healthWithFs()
        : json(200, { ok: true, text: './a:1:x\n', truncated: true, matches: [] }),
    async bodies => {
      const res = await provider().searchFiles('a1', '', 'x', {
        regex: false,
        caseSensitive: true,
        contextLines: 99,
        maxResults: 10_000,
      });
      assert.deepEqual(res, { text: './a:1:x\n', truncated: true });
      assert.deepEqual(bodies[0], {
        query: 'x',
        include: '*',
        path: '.',
        regex: false,
        case_sensitive: true,
        context_lines: 10,
        files_only: false,
        max_results: 500,
      });
    }
  );
});

test('/fs/glob is asked for mtime order and a path', async () => {
  await withFetch(
    url =>
      url.endsWith('/health')
        ? healthWithFs()
        : json(200, { ok: true, matches: ['src/a.ts'], truncated: false }),
    async bodies => {
      const res = await provider().glob('a1', '*.ts', { path: 'src', sort: 'mtime' });
      assert.deepEqual(res, { matches: ['src/a.ts'], truncated: false });
      assert.deepEqual(bodies[0], { pattern: '*.ts', path: 'src', sort: 'mtime', limit: 200 });
    }
  );
});

// ─── shell fallback, with and without ripgrep ───────────────────────────────

const RG = findRg();
const SHELL_SKIP = shellSkipReason();

for (const engine of ['grep', 'rg'] as const) {
  const skip =
    SHELL_SKIP || (engine === 'rg' && !RG ? 'ripgrep not installed (set RG_BIN)' : false);

  test(
    `shell fallback (${engine}): node_modules/.git excluded, empty pattern, options`,
    { skip },
    async () => {
      const root = makeProject();
      try {
        const bin = makeBin(root, engine === 'rg' ? RG : null);
        await withFetch(shellRunner(join(root, 'proj'), bin), async () => {
          const p = provider();
          const all = await p.searchFiles('a1', '', 'needle');
          const paths = new Set(
            all.text
              .split('\n')
              .filter(Boolean)
              .map(l => l.split(':')[0])
          );
          assert.deepEqual([...paths].sort(), ['./src/a.ts', './src/b.js']);
          assert.equal(all.truncated, false);

          const ts = await p.searchFiles('a1', '*.ts', 'needle', { caseSensitive: true });
          assert.equal(ts.text, './src/a.ts:3:needle here\n');

          const rx = await p.searchFiles('a1', '*.ts', 'ne+dle', {});
          assert.equal(rx.text.split('\n').filter(Boolean).length, 2);
          const lit = await p.searchFiles('a1', '*.ts', 'ne+dle', { regex: false });
          assert.equal(lit.text, '');

          const ctx = await p.searchFiles('a1', '*.ts', 'needle here', { contextLines: 1 });
          assert.equal(
            ctx.text,
            './src/a.ts-2-two\n./src/a.ts:3:needle here\n./src/a.ts-4-three\n'
          );

          const files = await p.searchFiles('a1', '*', 'needle', { filesOnly: true });
          assert.deepEqual(files.text.split('\n').filter(Boolean).sort(), [
            './src/a.ts',
            './src/b.js',
          ]);

          const cut = await p.searchFiles('a1', '*.ts', 'needle', { maxResults: 1 });
          assert.equal(cut.truncated, true);
          assert.equal(cut.text.split('\n').filter(Boolean).length, 1);
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  );

  test(`shell fallback (${engine}): glob by name, path and mtime`, { skip }, async () => {
    const root = makeProject();
    try {
      const bin = makeBin(root, engine === 'rg' ? RG : null);
      await withFetch(shellRunner(join(root, 'proj'), bin), async () => {
        const p = provider();
        assert.deepEqual((await p.glob('a1', '*.js')).matches, ['src/b.js']);
        assert.deepEqual((await p.glob('a1', 'src/**/*.ts')).matches, ['src/a.ts']);
        assert.deepEqual((await p.glob('a1', '*', { path: 'src' })).matches, [
          'src/a.ts',
          'src/b.js',
        ]);
        const recent = await p.glob('a1', '**/*', { sort: 'mtime' });
        assert.equal(recent.matches.at(-1), 'src/b.js'); // oldest last
        assert.ok(!recent.matches.some(m => m.includes('node_modules') || m.startsWith('.git/')));
        const cut = await p.glob('a1', '*', { limit: 1 });
        assert.equal(cut.matches.length, 1);
        assert.equal(cut.truncated, true);
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

// ─── tool layer: native args → executeTool → result text ────────────────────

class FakeSearchProvider extends ExecutionProvider {
  searches: { pattern: string; query: string; opts?: SearchFilesOptions }[] = [];
  globs: { pattern: string; opts?: GlobOptions }[] = [];
  constructor(
    private search: SearchFilesResult,
    private found: GlobResult = { matches: [], truncated: false }
  ) {
    super();
  }
  hasEnvironment(): boolean {
    return true;
  }
  getProject(): string | null {
    return null;
  }
  async searchFiles(_a: string, pattern: string, query: string, opts?: SearchFilesOptions) {
    this.searches.push({ pattern, query, opts });
    return this.search;
  }
  async glob(_a: string, pattern: string, opts?: GlobOptions) {
    this.globs.push({ pattern, opts });
    return this.found;
  }
}

function run(p: ExecutionProvider, name: string, args: Record<string, unknown>) {
  const call = toExecutionToolCall({ id: 'c1', name, arguments: args });
  return executeTool(call.tool, call.args, null, p, 'agent-1');
}

test('search_files forwards every native option', async () => {
  const p = new FakeSearchProvider({ text: './a:1:x\n', truncated: false });
  const res = await run(p, 'search_files', {
    query: 'foo(',
    pattern: '*.ts',
    regex: false,
    case_sensitive: true,
    context_lines: 2,
    files_only: true,
    max_results: 9999,
  });
  assert.equal(res.success, true);
  assert.equal(res.result, './a:1:x\n');
  assert.deepEqual(p.searches[0], {
    pattern: '*.ts',
    query: 'foo(',
    opts: {
      regex: false,
      caseSensitive: true,
      contextLines: 2,
      filesOnly: true,
      maxResults: 500,
    },
  });
});

test('search_files: defaults, empty pattern, truncation note, missing query', async () => {
  const p = new FakeSearchProvider({ text: './a:1:x\n', truncated: true });
  const res = await run(p, 'search_files', { query: 'x', pattern: '' });
  assert.equal(p.searches[0].pattern, '*');
  assert.equal(p.searches[0].opts?.regex, undefined);
  assert.equal(p.searches[0].opts?.maxResults, 100);
  assert.match(res.result ?? '', /\[truncated: showing the first 100 matches/);
  assert.equal(res.meta?.truncated, true);

  const empty = await run(new FakeSearchProvider({ text: '', truncated: false }), 'search_files', {
    query: 'zzz',
  });
  assert.equal(empty.result, 'No matches found');

  const missing = await run(p, 'search_files', { pattern: '*.ts' });
  assert.equal(missing.success, false);
});

test('glob tool: mtime order, path, truncation note', async () => {
  const p = new FakeSearchProvider(
    { text: '', truncated: false },
    { matches: ['src/new.ts', 'src/old.ts'], truncated: true }
  );
  const res = await run(p, 'glob', { pattern: '*.ts', path: './src/' });
  assert.equal(res.success, true);
  assert.match(res.result ?? '', /^src\/new\.ts\nsrc\/old\.ts\n\[truncated:/);
  assert.equal(p.globs[0].pattern, '*.ts');
  assert.equal(p.globs[0].opts?.sort, 'mtime');
  assert.equal(p.globs[0].opts?.path, 'src');

  const none = await run(new FakeSearchProvider({ text: '', truncated: false }), 'glob', {
    pattern: '*.zz',
  });
  assert.equal(none.result, 'No files found');
  assert.equal((await run(p, 'glob', {})).success, false);
});

test('native definitions expose search_files options and glob', () => {
  const byName = new Map(NATIVE_TOOL_DEFINITIONS.map(d => [d.function.name, d.function]));
  const search = byName.get('search_files');
  const props = Object.keys(
    (search?.parameters as { properties: Record<string, unknown> }).properties
  ).sort();
  assert.deepEqual(props, [
    'case_sensitive',
    'context_lines',
    'files_only',
    'max_results',
    'pattern',
    'query',
    'regex',
  ]);
  const glob = byName.get('glob');
  assert.ok(glob);
  assert.deepEqual((glob.parameters as { required: string[] }).required, ['pattern']);
});
