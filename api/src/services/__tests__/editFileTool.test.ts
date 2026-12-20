// edit_file native tool (ADR docs/adr-sandbox-agentic-loop-2026-11-06.md, P5 /
// Lot 2 §5): exact string replacement with typed errors, CRLF preserved, a
// short unified diff in the result, and the same guards as write_file.

import test from 'node:test';
import assert from 'node:assert/strict';
import { executeTool } from '../agentTools.js';
import { ExecutionProvider } from '../execution/executionProvider.js';
import { FsError, closestMatchHint } from '../execution/fsErrors.js';
import { unifiedDiff } from '../execution/unifiedDiff.js';
import { NATIVE_TOOL_DEFINITIONS, toExecutionToolCall } from '../nativeTools.js';
import { checkToolHooks } from '../toolHooks.js';

/**
 * In-memory project. Uses the default ExecutionProvider.editFile (readFile +
 * applyEdit + writeFile), i.e. the API-side path. Paths under `secret/` are
 * refused the way the runner refuses a path outside the workspace.
 */
class MemoryProvider extends ExecutionProvider {
  files = new Map<string, string>();
  writes: string[] = [];

  constructor(files: Record<string, string> = {}) {
    super();
    for (const [k, v] of Object.entries(files)) this.files.set(k, v);
  }
  hasEnvironment(): boolean {
    return true;
  }
  getProject(): string | null {
    return null;
  }
  private guard(path: string) {
    if (path.startsWith('secret/')) {
      throw new FsError('PATH_FORBIDDEN', `path escapes the workspace: ${path}`);
    }
  }
  async readFile(_agentId: string, path: string): Promise<string> {
    this.guard(path);
    const content = this.files.get(path);
    if (content === undefined) throw new FsError('NOT_FOUND', `no such file: ${path}`);
    return content;
  }
  async writeFile(_agentId: string, path: string, content: string): Promise<void> {
    this.guard(path);
    this.writes.push(path);
    this.files.set(path, content);
  }
}

/** Call the tool the way the agent loop does: native arguments → positional args. */
function edit(provider: ExecutionProvider, args: Record<string, unknown>) {
  const call = toExecutionToolCall({ id: 'c1', name: 'edit_file', arguments: args });
  return executeTool(call.tool, call.args, null, provider, 'agent-1');
}

const SRC = ['function add(a, b) {', '  return a + b;', '}', '', 'export { add };', ''].join('\n');

test('single occurrence: replaced in place, diff returned', async () => {
  const p = new MemoryProvider({ 'src/math.js': SRC });
  const r = await edit(p, {
    path: 'src/math.js',
    old_string: '  return a + b;',
    new_string: '  return a + b + 0;',
  });
  assert.equal(r.success, true, r.error);
  assert.equal(p.files.get('src/math.js'), SRC.replace('a + b;', 'a + b + 0;'));
  assert.equal(r.meta?.replacements, 1);
  assert.match(r.result || '', /^File edited: src\/math\.js \(1 replacement\)\n/);
  assert.match(r.result || '', /--- a\/src\/math\.js\n\+\+\+ b\/src\/math\.js\n@@ -1,5 \+1,5 @@/);
  assert.match(r.result || '', /\n- {2}return a \+ b;\n\+ {2}return a \+ b \+ 0;\n/);
});

test('old/new strings are not trimmed or unquoted (indentation, newlines, quotes kept)', async () => {
  const p = new MemoryProvider({ 'a.txt': 'x = "q"\n  indented\n' });
  const r = await edit(p, { path: 'a.txt', old_string: '"q"', new_string: '"r"' });
  assert.equal(r.success, true, r.error);
  assert.equal(p.files.get('a.txt'), 'x = "r"\n  indented\n');
  const r2 = await edit(p, { path: 'a.txt', old_string: '  indented\n', new_string: '' });
  assert.equal(r2.success, true, r2.error);
  assert.equal(p.files.get('a.txt'), 'x = "r"\n');
});

test('absent old_string: NO_MATCH with the closest lines, file untouched', async () => {
  const p = new MemoryProvider({ 'src/math.js': SRC });
  const r = await edit(p, {
    path: 'src/math.js',
    old_string: 'return a+b;',
    new_string: 'return b + a;',
  });
  assert.equal(r.success, false);
  assert.match(r.error || '', /^NO_MATCH: old_string not found in src\/math\.js/);
  assert.match(r.error || '', /Closest lines/);
  assert.match(r.error || '', / {5}2\t {2}return a \+ b;/);
  assert.equal(r.meta?.code, 'NO_MATCH');
  assert.deepEqual(p.writes, []);
});

test('multiple occurrences without replace_all: AMBIGUOUS_MATCH with the count', async () => {
  const p = new MemoryProvider({ 'f.txt': 'foo\nbar foo\nfoo\n' });
  const r = await edit(p, { path: 'f.txt', old_string: 'foo', new_string: 'baz' });
  assert.equal(r.success, false);
  assert.match(r.error || '', /^AMBIGUOUS_MATCH: old_string occurs 3 times in f\.txt/);
  assert.deepEqual(p.writes, []);
});

test('replace_all replaces every occurrence (boolean or string flag)', async () => {
  const p = new MemoryProvider({ 'f.txt': 'foo\nbar foo\nfoo\n' });
  const r = await edit(p, {
    path: 'f.txt',
    old_string: 'foo',
    new_string: 'baz',
    replace_all: true,
  });
  assert.equal(r.success, true, r.error);
  assert.equal(p.files.get('f.txt'), 'baz\nbar baz\nbaz\n');
  assert.equal(r.meta?.replacements, 3);
  assert.match(r.result || '', /\(3 replacements\)/);

  const p2 = new MemoryProvider({ 'f.txt': 'a a' });
  const r2 = await edit(p2, {
    path: 'f.txt',
    old_string: 'a',
    new_string: 'b',
    replace_all: 'true',
  });
  assert.equal(r2.success, true, r2.error);
  assert.equal(p2.files.get('f.txt'), 'b b');
});

test('CRLF file: an LF old_string matches and the file keeps CRLF endings', async () => {
  const p = new MemoryProvider({ 'win.txt': 'one\r\ntwo\r\nthree\r\n' });
  const r = await edit(p, {
    path: 'win.txt',
    old_string: 'one\ntwo\n',
    new_string: 'one\ntwo and a half\n',
  });
  assert.equal(r.success, true, r.error);
  assert.equal(p.files.get('win.txt'), 'one\r\ntwo and a half\r\nthree\r\n');
  // The CR is not shown in the diff.
  assert.match(r.result || '', /\n-two\n\+two and a half\n/);
});

test('empty old_string and old_string == new_string are refused', async () => {
  const p = new MemoryProvider({ 'f.txt': 'foo' });
  const empty = await edit(p, { path: 'f.txt', old_string: '', new_string: 'x' });
  assert.equal(empty.success, false);
  assert.match(empty.error || '', /^INVALID_ARGUMENT: old_string must not be empty/);
  const same = await edit(p, { path: 'f.txt', old_string: 'foo', new_string: 'foo' });
  assert.equal(same.success, false);
  assert.match(same.error || '', /^INVALID_ARGUMENT: old_string and new_string are identical/);
  assert.deepEqual(p.writes, []);
});

test('blocked path: provider PATH_FORBIDDEN is reported, traversal is normalized away', async () => {
  const p = new MemoryProvider({ 'secret/key': 'k=1', 'etc/passwd': 'root' });
  const forbidden = await edit(p, { path: 'secret/key', old_string: 'k=1', new_string: 'k=2' });
  assert.equal(forbidden.success, false);
  assert.match(forbidden.error || '', /^PATH_FORBIDDEN: /);
  assert.equal(forbidden.meta?.code, 'PATH_FORBIDDEN');
  assert.equal(p.files.get('secret/key'), 'k=1');

  // `..` segments are stripped before the provider sees the path, so the
  // edit stays inside the project root.
  const traversal = await edit(p, {
    path: '../../etc/passwd',
    old_string: 'root',
    new_string: 'x',
  });
  assert.equal(traversal.success, true, traversal.error);
  assert.deepEqual(p.writes, ['etc/passwd']);
});

test('missing file: NOT_FOUND', async () => {
  const r = await edit(new MemoryProvider(), { path: 'nope.ts', old_string: 'a', new_string: 'b' });
  assert.equal(r.success, false);
  assert.match(r.error || '', /^NOT_FOUND: /);
});

test('a tool hook rule written for write_file also guards edit_file', () => {
  const hooks = {
    enabled: true,
    rules: [
      {
        id: 'env',
        name: 'No .env writes',
        enabled: true,
        pattern: '\\.env\\b',
        action: 'block' as const,
        tools: ['write_file'],
      },
    ],
  };
  const call = toExecutionToolCall({
    id: 'c1',
    name: 'edit_file',
    arguments: { path: '.env', old_string: 'A=1', new_string: 'A=2' },
  });
  assert.equal(checkToolHooks(hooks, call.tool, call.args).allowed, false);
  assert.equal(checkToolHooks(hooks, 'edit_file', ['src/a.ts', 'x', 'y']).allowed, true);
  // The alias is one-way: a rule for edit_file does not cover run_command.
  assert.equal(
    checkToolHooks(
      { enabled: true, rules: [{ ...hooks.rules[0], tools: ['edit_file'] }] },
      'run_command',
      ['cat .env']
    ).allowed,
    true
  );
});

test('edit_file is advertised and preferred over write_file in the descriptions', () => {
  const byName = new Map(NATIVE_TOOL_DEFINITIONS.map(d => [d.function.name, d.function]));
  const editDef = byName.get('edit_file');
  assert.ok(editDef);
  assert.deepEqual((editDef.parameters as { required: string[] }).required, [
    'path',
    'old_string',
    'new_string',
  ]);
  assert.match(editDef.description, /PREFER THIS over write_file/);
  assert.match(byName.get('write_file')?.description || '', /use edit_file instead/);
  for (const name of ['edit_file', 'write_file']) {
    assert.doesNotMatch(byName.get(name)?.description || '', /read first/i);
  }
});

// ─── Helpers ────────────────────────────────────────────────────────────────

test('unifiedDiff: 3 lines of context, separate hunks for distant changes', () => {
  const before = Array.from({ length: 20 }, (_, i) => `l${i + 1}`).join('\n') + '\n';
  const after = before.replace('l2\n', 'L2\n').replace('l18\n', 'L18\n');
  const diff = unifiedDiff('f', before, after);
  assert.equal(
    diff,
    [
      '--- a/f',
      '+++ b/f',
      '@@ -1,5 +1,5 @@',
      ' l1',
      '-l2',
      '+L2',
      ' l3',
      ' l4',
      ' l5',
      '@@ -15,6 +15,6 @@',
      ' l15',
      ' l16',
      ' l17',
      '-l18',
      '+L18',
      ' l19',
      ' l20',
      '',
    ].join('\n')
  );
  assert.equal(unifiedDiff('f', before, before), '');
});

test('unifiedDiff: pure insertion and deletion headers', () => {
  assert.match(unifiedDiff('f', 'a\nb\n', 'a\nx\nb\n'), /@@ -1,2 \+1,3 @@\n a\n\+x\n b\n/);
  assert.match(unifiedDiff('f', '', 'new\n'), /@@ -0,0 \+1 @@\n\+new\n/);
});

test('closestMatchHint: indentation mismatch scores, unrelated text does not', () => {
  const content = 'alpha\n    def run(self):\n        pass\n';
  assert.match(
    closestMatchHint(content, 'def run(self):\n    pass'),
    / {5}2\t {4}def run\(self\):/
  );
  assert.equal(closestMatchHint(content, 'zzzz qqqq'), '');
});
