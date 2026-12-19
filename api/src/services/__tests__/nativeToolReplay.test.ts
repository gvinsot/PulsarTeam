// ADR docs/adr-sandbox-agentic-loop-2026-11-06.md, Lot 2 §6: the native tool
// trace is replayed as call/result pairs, the last K in full and older ones as
// one-line digests, and every replayed call keeps its result for each provider.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentManager } from '../agentManager.js';
import { ClaudeProvider, OpenAIProvider, VLLMProvider } from '../llmProviders.js';
import {
  ensureToolPairing,
  interruptedWorkflowHistory,
  replayNativeToolHistory,
} from '../agentManager/nativeToolHistory.js';
import { inLoopBudget, replaySettings, slideToolResults } from '../agentManager/inLoopBudget.js';
import {
  capStoredTraceEntry,
  DEFAULT_REPLAY_FULL_RESULTS,
  isLot2Enabled,
  replayFullResults,
  STORED_RESULT_MAX_CHARS,
  toolTraceDigest,
  type TraceEntryLike,
} from '../agentManager/toolTraceDigest.js';

type Msg = Record<string, unknown> & { role: string; content?: string };

function numbered(from: number, to: number): string {
  const lines: string[] = [];
  for (let n = from; n <= to; n++) lines.push(`${String(n).padStart(6)}\tline ${n}`);
  return lines.join('\n');
}

function readTrace(id: string, path: string, lines = 3): TraceEntryLike {
  return {
    id,
    name: 'read_file',
    arguments: { path },
    result: { success: true, result: `${path}:\n${numbered(1, lines)}` },
  };
}

function history(traceCount: number, perMessage = 3): Msg[] {
  const out: Msg[] = [{ role: 'user', content: 'Fix the failing test' }];
  let id = 0;
  while (id < traceCount) {
    const trace: TraceEntryLike[] = [];
    for (let i = 0; i < perMessage && id < traceCount; i++, id++) {
      trace.push(readTrace(`toolu_${id}`, `src/f${id}.ts`));
    }
    out.push({ role: 'assistant', content: '(used tools: read_file)', nativeToolTrace: trace });
    out.push({ role: 'user', content: '[SYSTEM REMINDER] the task is still open' });
  }
  return out;
}

// ─── Provider-side pairing checks ───────────────────────────────────────────

function assertOpenAIChatPaired(mapped: Array<Record<string, any>>): void {
  for (let i = 0; i < mapped.length; i++) {
    const m = mapped[i];
    if (m.role === 'tool') {
      // Each tool message answers a call of the nearest assistant before it.
      let j = i - 1;
      while (j >= 0 && mapped[j].role === 'tool') j--;
      const ids = (mapped[j]?.tool_calls || []).map((c: any) => c.id);
      assert.ok(ids.includes(m.tool_call_id), `orphan tool message ${m.tool_call_id}`);
    }
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      const answered = new Set<string>();
      for (let j = i + 1; j < mapped.length && mapped[j].role === 'tool'; j++) {
        answered.add(mapped[j].tool_call_id);
      }
      for (const call of m.tool_calls) assert.ok(answered.has(call.id), `unanswered ${call.id}`);
    }
  }
  const ids = mapped.flatMap(m => (m.tool_calls || []).map((c: any) => c.id));
  assert.equal(new Set(ids).size, ids.length, 'tool call ids are unique');
}

function assertResponsesPaired(input: Array<Record<string, any>>): void {
  const calls = input.filter(i => i.type === 'function_call').map(i => i.call_id);
  const outputs = input.filter(i => i.type === 'function_call_output').map(i => i.call_id);
  assert.deepEqual(outputs, calls, 'one output per call, in order');
  assert.equal(new Set(calls).size, calls.length);
  for (let i = 0; i < input.length; i++) {
    if (input[i].type === 'function_call_output') {
      assert.equal(input[i - 1]?.type, 'function_call');
      assert.equal(input[i - 1].call_id, input[i].call_id);
    }
  }
}

function assertAnthropicPaired(sanitized: Array<Record<string, any>>): void {
  const blocks = (m: any) => (Array.isArray(m?.content) ? m.content : []);
  for (let i = 0; i < sanitized.length; i++) {
    const m = sanitized[i];
    if (i > 0) assert.notEqual(m.role, sanitized[i - 1].role, 'roles alternate');
    const uses = blocks(m).filter((b: any) => b.type === 'tool_use');
    for (const use of uses) assert.match(use.id, /^[a-zA-Z0-9_-]+$/);
    if (uses.length > 0) {
      const next = blocks(sanitized[i + 1]).filter((b: any) => b.type === 'tool_result');
      assert.deepEqual(
        next.map((b: any) => b.tool_use_id),
        uses.map((u: any) => u.id),
        'each tool_use is answered by the next user message'
      );
    }
    const results = blocks(m).filter((b: any) => b.type === 'tool_result');
    if (results.length > 0) {
      const prev = blocks(sanitized[i - 1]).filter((b: any) => b.type === 'tool_use');
      for (const r of results) {
        assert.ok(
          prev.some((u: any) => u.id === r.tool_use_id),
          `orphan tool_result ${r.tool_use_id}`
        );
      }
    }
  }
}

async function serializeEverywhere(messages: Msg[]): Promise<void> {
  const claude = new ClaudeProvider('test-key', 'claude-sonnet-5-5') as any;
  assertAnthropicPaired(claude._sanitizeMessages(claude._mapMessages(messages)));

  const openai = new OpenAIProvider('test-key', 'gpt-4o') as any;
  assertOpenAIChatPaired(openai._mapMessages(messages));

  let responsesInput: any = null;
  openai.client = {
    responses: {
      create: async (params: any) => {
        responsesInput = params.input;
        return { output: [], output_text: 'ok', usage: {} };
      },
    },
  };
  await openai._responsesChat(messages, {}).catch(() => {});
  assert.ok(Array.isArray(responsesInput), 'Responses API request was built');
  assertResponsesPaired(responsesInput);

  // vLLM / Mistral / Ollama share mapOpenAIMessages; check the wire request.
  const vllm = new VLLMProvider('http://vllm.local', 'qwen', '') as any;
  let sent: any = null;
  vllm.client = {
    chat: {
      completions: {
        create: async (params: any) => {
          sent = params.messages;
          return { choices: [{ message: { content: 'ok' } }], usage: {} };
        },
      },
    },
  };
  await vllm.chat(messages, {});
  assertOpenAIChatPaired(sent);
}

// ─── Flag and configuration ─────────────────────────────────────────────────

test('AGENT_LOOP_V2_LOT2 gates the lot and K is configurable', () => {
  assert.equal(isLot2Enabled({}), false);
  assert.equal(isLot2Enabled({ AGENT_LOOP_V2_LOT2: 'true' }), true);
  assert.equal(replayFullResults({}), DEFAULT_REPLAY_FULL_RESULTS);
  assert.equal(DEFAULT_REPLAY_FULL_RESULTS, 8);
  assert.equal(replayFullResults({ AGENT_LOOP_REPLAY_FULL_RESULTS: '3' }), 3);
  assert.equal(replayFullResults({ AGENT_LOOP_REPLAY_FULL_RESULTS: '0' }), 0);
  assert.equal(replayFullResults({ AGENT_LOOP_REPLAY_FULL_RESULTS: '-2' }), 8);
  assert.equal(replayFullResults({ AGENT_LOOP_REPLAY_FULL_RESULTS: 'many' }), 8);
});

// ─── Digest ─────────────────────────────────────────────────────────────────

test('a digest says what the call did and how it ended, on one line', () => {
  assert.equal(
    toolTraceDigest({
      name: 'read_file',
      arguments: { path: 'src/a.ts', start_line: 1, end_line: 200 },
      result: { success: true, result: 'x' },
    }),
    'read_file src/a.ts L1-200 ✓'
  );
  // Range taken from the cat -n numbers when the call gave none.
  assert.equal(toolTraceDigest(readTrace('r', 'src/b.ts', 42)), 'read_file src/b.ts L1-42 ✓');
  assert.equal(
    toolTraceDigest({
      name: 'run_command',
      arguments: { command: 'npm test' },
      result: { success: true, result: 'exit_code=1\nFAIL', meta: { exitCode: 1 } },
    }),
    'run_command "npm test" exit=1'
  );
  assert.equal(
    toolTraceDigest({
      name: 'edit_file',
      arguments: { path: 'src/a.ts', old_string: 'a', new_string: 'b' },
      result: { success: false, error: 'NO_MATCH:\n old_string not found' },
    }),
    'edit_file src/a.ts ✗ NO_MATCH: old_string not found'
  );
  assert.equal(
    toolTraceDigest({
      name: 'search_files',
      arguments: { pattern: 'TODO', path: 'src' },
      result: { success: true, result: '' },
    }),
    'search_files "TODO" src ✓'
  );
});

// ─── Replay with K full results ─────────────────────────────────────────────

test('without K every result is replayed in full (baseline, flag off)', () => {
  const replay = replayNativeToolHistory(history(12));
  const tools = replay.filter(m => m.role === 'tool');
  assert.equal(tools.length, 12);
  assert.ok(tools.every(t => String(t.content).includes('line 3')));
});

test('the last K results stay in full and older ones shrink to a digest', () => {
  const source = history(11);
  const before = structuredClone(source);
  const replay = replayNativeToolHistory(source, 131072, { fullResults: 8 });
  const tools = replay.filter(m => m.role === 'tool');
  assert.equal(tools.length, 11, 'every call keeps a result');
  const older = tools.slice(0, 3);
  const recent = tools.slice(3);
  for (const [i, t] of older.entries()) {
    assert.equal(t.content, `[older result, output not kept] read_file src/f${i}.ts L1-3 ✓`);
  }
  for (const t of recent) assert.match(String(t.content), /"success":true.*line 3/s);
  assert.deepEqual(source, before, 'stored history is never mutated');
  // The original assistant text and user turns keep their order after the pairs.
  assert.deepEqual(
    replay.filter(m => m.role !== 'tool' && !m.toolCalls).map(m => m.content),
    before.map(m => m.content)
  );
});

test('older calls replay short arguments; K=0 keeps only digests', () => {
  const source: Msg[] = [
    { role: 'user', content: 'go' },
    {
      role: 'assistant',
      content: '(used tools: write_file)',
      nativeToolTrace: [
        {
          id: 'w1',
          name: 'write_file',
          arguments: { path: 'big.txt', content: 'z'.repeat(50_000) },
          result: { success: true, result: 'Wrote 50000 chars' },
        },
      ],
    },
  ];
  const replay = replayNativeToolHistory(source, 131072, { fullResults: 0 });
  const call = replay.find(m => Array.isArray(m.toolCalls)) as any;
  assert.ok(call.toolCalls[0].arguments.content.length <= 200);
  assert.equal(call.toolCalls[0].arguments.path, 'big.txt');
  assert.equal(
    replay.find(m => m.role === 'tool')?.content,
    '[older result, output not kept] write_file big.txt ✓'
  );
});

// ─── Storage cap ────────────────────────────────────────────────────────────

test('a stored trace entry is capped, keeps head, tail and meta, and is not mutated', () => {
  const output = 'HEAD' + 'x'.repeat(100_000) + 'FAIL: expected 2';
  const entry = {
    id: 'c1',
    name: 'run_command',
    arguments: { command: 'npm test' },
    result: { success: true, result: output, meta: { exitCode: 1, command: 'npm test' } },
  };
  const capped = capStoredTraceEntry(entry);
  const stored = capped.result?.result as string;
  assert.ok(stored.length <= STORED_RESULT_MAX_CHARS);
  assert.ok(stored.startsWith('HEAD') && stored.endsWith('FAIL: expected 2'));
  assert.match(stored, /chars \/ \d+ lines omitted/);
  assert.deepEqual(capped.result?.meta, { exitCode: 1, command: 'npm test' });
  assert.equal(entry.result.result, output);

  const objectResult = capStoredTraceEntry({
    id: 'o',
    name: 'list_dir',
    result: { success: true, result: { files: Array(5000).fill('some/long/path/file.ts') } },
  });
  assert.equal(typeof objectResult.result?.result, 'string');
  assert.ok(String(objectResult.result?.result).length <= STORED_RESULT_MAX_CHARS);

  const small = { id: 's', name: 'read_file', result: { success: true, result: { a: 1 } } };
  assert.deepEqual(capStoredTraceEntry(small), small);
});

// ─── Pairing guarantee ──────────────────────────────────────────────────────

test('pairing: missing results are synthesized, orphans dropped, duplicate ids renamed', () => {
  const messages: Msg[] = [
    { role: 'user', content: 'go' },
    { role: 'tool', toolCallId: 'ghost', content: 'orphan before any call' },
    {
      role: 'assistant',
      content: '',
      toolCalls: [
        { id: 'a', name: 'read_file', arguments: {} },
        { id: 'b', name: 'read_file', arguments: {} },
      ],
    },
    { role: 'tool', toolCallId: 'a', content: 'A' },
    { role: 'tool', toolCallId: 'zzz', content: 'answers nothing' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'list_dir', arguments: {} }] },
    { role: 'tool', toolCallId: 'a', content: 'A again' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'call_0', name: 'glob', arguments: {} }] },
    { role: 'tool', toolCallId: 'call_0', content: 'fallback id' },
    { role: 'assistant', content: 'done' },
  ];
  const fixed = ensureToolPairing(messages);
  assert.deepEqual(
    fixed.map(m => [m.role, m.toolCallId ?? (m.toolCalls as any)?.map((c: any) => c.id)]),
    [
      ['user', undefined],
      ['assistant', ['a', 'b']],
      ['tool', 'a'],
      ['tool', 'b'],
      ['assistant', ['r00000000']],
      ['tool', 'r00000000'],
      ['assistant', ['r00000001']],
      ['tool', 'r00000001'],
      ['assistant', undefined],
    ]
  );
  assert.equal(fixed[3].toolError, true);
  assert.match(String(fixed[3].content), /No result was recorded/);
  assert.equal(fixed[5].content, 'A again');
  // Renamed ids fit Mistral's 9-char alphanumeric format.
  assert.match(String(fixed[5].toolCallId), /^[a-zA-Z0-9]{9}$/);
  assert.equal(messages[5].toolCalls && (messages[5].toolCalls as any)[0].id, 'a');
});

// ─── Serialization per provider ─────────────────────────────────────────────

test('replayed history serializes with every call answered for each provider', async () => {
  const base = history(20, 4);
  // Same fallback id on every turn (provider sent none) and a failed command.
  (base[1].nativeToolTrace as TraceEntryLike[])[0].id = 'call_0';
  (base[3].nativeToolTrace as TraceEntryLike[])[0].id = 'call_0';
  (base[5].nativeToolTrace as TraceEntryLike[]).push({
    id: 'cmd',
    name: 'run_command',
    arguments: { command: 'npm test' },
    result: { success: true, result: 'exit_code=1', meta: { exitCode: 1 } },
  });
  // A trace entry with no result (aborted turn) is skipped, not left unanswered.
  (base[7].nativeToolTrace as TraceEntryLike[]).push({ id: 'aborted', name: 'read_file' });
  for (const options of [{}, { fullResults: 8 }, { fullResults: 0 }]) {
    const replay = replayNativeToolHistory(
      [{ role: 'system', content: 'sys' }, ...base, { role: 'user', content: 'continue' }],
      131072,
      options
    );
    await serializeEverywhere(replay);
  }
});

test('pairing survives the 30-entry prune and history slices at any cut', async () => {
  const base = history(40, 2);
  for (let cut = 0; cut < base.length; cut++) {
    const pruned = base.slice(cut).slice(-30);
    const replay = replayNativeToolHistory(
      [...pruned, { role: 'user', content: 'continue' }],
      131072,
      {
        fullResults: 8,
      }
    );
    assertOpenAIChatPaired(new OpenAIProvider('k', 'gpt-4o')._mapMessages(replay));
  }
  await serializeEverywhere(
    replayNativeToolHistory([...base.slice(-30), { role: 'user', content: 'go' }], 131072, {
      fullResults: 8,
    })
  );
});

// ─── Compaction and the agent loop ──────────────────────────────────────────

async function setup() {
  const manager = new AgentManager(
    { emit() {}, to: () => ({ emit() {} }) },
    null,
    null,
    null
  ) as any;
  const created = await manager.create({ name: 'Dev', runner: 'sandbox' });
  const agent = manager.agents.get(created.id);
  manager._buildSystemPrompt = async () => 'You fix bugs.';
  manager.resolveLlmConfig = () => ({ provider: 'mistral', model: 'test', contextLength: 131072 });
  manager._processPostResponseActions = async () => ({ earlyReturn: null });
  return { manager, agent };
}

function response(text = '', toolCalls: any[] = []) {
  return {
    fullResponse: text,
    toolCalls,
    thinkingBuffer: '',
    finishReason: 'stop',
    outputTokens: 1,
    durationMs: 1,
  };
}

test('mechanical compaction keeps tool digests and leaves a pairable history', async () => {
  const { manager, agent } = await setup();
  // Unreachable endpoint: the LLM summary fails, the mechanical one is built.
  manager.resolveLlmConfig = () => ({
    provider: 'vllm',
    endpoint: 'http://127.0.0.1:9',
    model: 'test',
    contextLength: 8192,
  });
  const entries = history(30, 2);
  (entries[1].nativeToolTrace as TraceEntryLike[]).push({
    id: 'cmd',
    name: 'run_command',
    arguments: { command: 'npm test' },
    result: { success: true, result: 'x'.repeat(200_000), meta: { exitCode: 1 } },
  });
  // Big result kept in toKeep too: the hard-truncate pass caps it.
  (entries.at(-2)?.nativeToolTrace as TraceEntryLike[]).push({
    id: 'big',
    name: 'read_file',
    arguments: { path: 'huge.log' },
    result: { success: true, result: 'y'.repeat(200_000) },
  });
  agent.conversationHistory = entries;
  await manager._compactHistory(agent, 6);
  const [summary, ...kept] = agent.conversationHistory;
  assert.equal(summary.type, 'compaction-summary');
  assert.match(summary.content, /Last tool results:/);
  assert.match(summary.content, /- read_file src\/f\d+\.ts L1-3 ✓/);
  assert.equal(kept.length, 6);
  const bigEntry = kept
    .flatMap((m: any) => m.nativeToolTrace || [])
    .find((t: any) => t.id === 'big');
  assert.ok(bigEntry.result.result.length <= STORED_RESULT_MAX_CHARS);
  await serializeEverywhere(
    replayNativeToolHistory([...agent.conversationHistory, { role: 'user', content: 'go' }], 8192, {
      fullResults: 8,
    })
  );
});

test('the LLM summary input lists what each turn read, changed and tested', async () => {
  const { manager, agent } = await setup();
  let prompt = '';
  manager.resolveLlmConfig = () => ({
    provider: 'vllm',
    endpoint: 'http://unused',
    model: 'test',
    contextLength: 131072,
  });
  const entries = history(12, 2);
  (entries[1].nativeToolTrace as TraceEntryLike[]).push({
    id: 'cmd',
    name: 'run_command',
    arguments: { command: 'npm test' },
    result: { success: true, result: 'exit_code=1', meta: { exitCode: 1 } },
  });
  agent.conversationHistory = entries;
  const llm = await import('../llmProviders.js');
  const originalChat = llm.VLLMProvider.prototype.chat;
  llm.VLLMProvider.prototype.chat = async function (messages: any[]) {
    prompt = messages.map(m => m.content).join('\n');
    return { content: 'summary' };
  };
  try {
    await manager._compactHistory(agent, 4);
  } finally {
    llm.VLLMProvider.prototype.chat = originalChat;
  }
  assert.match(prompt, /\[Tools\]:\n- read_file src\/f0\.ts L1-3 ✓/);
  assert.match(prompt, /- run_command "npm test" exit=1/);
});

test('scenario: after a reminder the agent sees what it read and does not read it again', async t => {
  const previous = { ...process.env };
  process.env.AGENT_LOOP_V2_LOT2 = 'true';
  process.env.AGENT_LOOP_REPLAY_FULL_RESULTS = '2';
  t.after(() => {
    for (const key of ['AGENT_LOOP_V2_LOT2', 'AGENT_LOOP_REPLAY_FULL_RESULTS']) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  const { manager, agent } = await setup();
  const executed: string[] = [];
  manager._processToolCalls = async (_id: string, tools: any[]) =>
    tools.map(tool => {
      executed.push(`${tool.name} ${tool.arguments.path ?? tool.arguments.command}`);
      return tool.name === 'read_file'
        ? {
            toolCallId: tool.id,
            success: true,
            result: `${tool.arguments.path}:\n${numbered(1, 3)}\n${'p'.repeat(30_000)}`,
          }
        : {
            toolCallId: tool.id,
            success: true,
            result: 'exit_code=1\nFAIL sum.test.ts',
            meta: { exitCode: 1 },
          };
    });

  // A model that reads a file only when the conversation shows no read of it.
  const wanted = ['src/sum.ts', 'src/sum.test.ts', 'package.json'];
  const prompts: any[][] = [];
  manager._streamAndContinue = async (_a: any, _id: string, messages: any[]) => {
    prompts.push(structuredClone(messages));
    const known = new Set<string>();
    for (const m of messages) {
      for (const call of m.toolCalls || []) {
        if (call.name === 'read_file') known.add(call.arguments.path);
      }
    }
    const next = wanted.find(path => !known.has(path));
    if (next) {
      return response('', [
        { id: `read_${prompts.length}`, name: 'read_file', arguments: { path: next } },
      ]);
    }
    const ranTests = messages.some((m: any) =>
      (m.toolCalls || []).some((c: any) => c.name === 'run_command')
    );
    if (!ranTests) {
      return response('', [
        { id: `cmd_${prompts.length}`, name: 'run_command', arguments: { command: 'npm test' } },
      ]);
    }
    return response('Read the code and the test; the test fails, fixing next.');
  };

  await manager.sendMessage(agent.id, 'Fix the failing sum test', () => {});
  assert.deepEqual(executed, [
    'read_file src/sum.ts',
    'read_file src/sum.test.ts',
    'read_file package.json',
    'run_command npm test',
  ]);
  const stored = agent.conversationHistory.at(-1).nativeToolTrace;
  assert.equal(stored.length, 4);
  assert.ok(stored[0].result.result.length <= STORED_RESULT_MAX_CHARS, 'stored result capped');

  await manager.sendMessage(agent.id, '[SYSTEM REMINDER] The task is still open.', () => {});
  assert.equal(executed.length, 4, 'nothing is read or run again after the reminder');
  const replayed = prompts.at(-1) || [];
  const tools = replayed.filter((m: any) => m.role === 'tool').map((m: any) => m.content);
  assert.equal(tools.length, 4);
  // K=2: the two oldest reads are digests, the last read and the test run are full.
  assert.equal(tools[0], '[older result, output not kept] read_file src/sum.ts L1-3 ✓');
  assert.equal(tools[1], '[older result, output not kept] read_file src/sum.test.ts L1-3 ✓');
  assert.match(tools[2], /package\.json/);
  assert.match(tools[3], /"exit_code":1.*FAIL sum\.test\.ts/s);
  await serializeEverywhere(replayed);
});

// ─── Lot 2, long loops: sliding budget inside one message (inLoopBudget.ts) ─

type LoopMsg = Record<string, unknown> & { role: string; content?: unknown };

/** One in-loop round as chat.ts appends it: assistant{toolCalls} + tool results. */
function loopRound(ids: string[], body: (id: string) => string, failed = false): LoopMsg[] {
  return [
    {
      role: 'assistant',
      content: '',
      toolCalls: ids.map(id => ({
        id,
        name: 'write_file',
        arguments: { path: `src/${id}.ts`, content: 'c'.repeat(5_000) },
      })),
    },
    ...ids.map(id => ({ role: 'tool', toolCallId: id, toolError: failed, content: body(id) })),
  ];
}

function loopMessages(rounds: number): LoopMsg[] {
  const out: LoopMsg[] = [
    { role: 'system', content: 'You fix bugs.' },
    { role: 'user', content: 'Fix it' },
  ];
  for (let r = 0; r < rounds; r++) {
    out.push(
      ...loopRound([`toolu_${r}`], id =>
        JSON.stringify({ success: true, result: `${id} ${'x'.repeat(3_000)}`, error: null })
      )
    );
  }
  return out;
}

test('inLoopBudget is off unless Lot 2 and AGENT_LOOP_INLOOP_FULL_RESULTS are set', () => {
  assert.equal(inLoopBudget({}), null);
  assert.equal(inLoopBudget({ AGENT_LOOP_INLOOP_FULL_RESULTS: '8' }), null);
  assert.equal(inLoopBudget({ AGENT_LOOP_V2_LOT2: 'true' }), null);
  assert.equal(
    inLoopBudget({ AGENT_LOOP_V2_LOT2: 'true', AGENT_LOOP_INLOOP_FULL_RESULTS: 'x' }),
    null
  );
  assert.deepEqual(
    inLoopBudget({ AGENT_LOOP_V2_LOT2: 'true', AGENT_LOOP_INLOOP_FULL_RESULTS: '8' }),
    { keepFull: 8, slack: 8 }
  );
  assert.deepEqual(
    inLoopBudget({
      AGENT_LOOP_V2_LOT2: 'true',
      AGENT_LOOP_INLOOP_FULL_RESULTS: '0',
      AGENT_LOOP_INLOOP_SLACK: '0',
    }),
    { keepFull: 0, slack: 1 }
  );
  assert.equal(replaySettings({}), null);
  assert.deepEqual(replaySettings({ AGENT_LOOP_V2_LOT2: 'true' }), { full: 8, inLoop: null });
  assert.deepEqual(
    replaySettings({ AGENT_LOOP_V2_LOT2: 'true', AGENT_LOOP_INLOOP_FULL_RESULTS: '6' }),
    { full: 8, inLoop: 6 }
  );
});

test('slideToolResults waits for K + slack, then keeps the last K, ids and pairs', async () => {
  const budget = { keepFull: 4, slack: 4 };
  const below = loopMessages(8);
  const before = JSON.stringify(below);
  assert.deepEqual(slideToolResults(below, budget), { digested: 0, charsSaved: 0 });
  assert.equal(JSON.stringify(below), before, 'nothing changes within K + slack');

  const messages = loopMessages(9);
  const originals = messages.slice();
  const stats = slideToolResults(messages, budget);
  assert.equal(stats.digested, 5);
  assert.ok(stats.charsSaved > 5 * 3_000);
  const tools = messages.filter(m => m.role === 'tool');
  assert.deepEqual(
    tools.map(m => m.toolCallId),
    Array.from({ length: 9 }, (_, i) => `toolu_${i}`),
    'every id and pair stays'
  );
  for (const m of tools.slice(0, 5)) {
    assert.match(
      String(m.content),
      /^\[older result, output not kept\] write_file src\/toolu_\d\.ts ✓$/
    );
  }
  for (const m of tools.slice(5)) assert.match(String(m.content), /x{3000}/);
  // Digested calls keep id/name, their long arguments are cut; recent ones are intact.
  const calls = messages.filter(m => m.role === 'assistant').map(m => (m.toolCalls as any[])[0]);
  assert.ok(calls[0].arguments.content.length <= 200);
  assert.equal(calls[8].arguments.content.length, 5_000);
  // Input objects are never mutated (they may be shared with the stored trace).
  assert.match(String(originals[3].content), /x{3000}/);
  assert.equal((originals[2].toolCalls as any[])[0].arguments.content.length, 5_000);
  // Already-digested results are not counted again: next pass only after K + slack new ones.
  assert.equal(slideToolResults(messages, budget).digested, 0);
  assert.deepEqual(ensureToolPairing(messages as Msg[]), messages);
  await serializeEverywhere(messages as Msg[]);
});

test('slideToolResults keeps the latest error in full and digests with the stored trace', () => {
  const messages = loopMessages(2);
  messages.push(
    ...loopRound(
      ['cmd_1'],
      () =>
        JSON.stringify({
          success: false,
          exit_code: 2,
          result: 'FAIL sum.test.ts\n' + 'e'.repeat(2_000),
          error: 'Command failed',
        }),
      true
    )
  );
  for (let r = 0; r < 6; r++) {
    messages.push(
      ...loopRound([`later_${r}`], id => JSON.stringify({ success: true, result: id }))
    );
  }
  const traces = new Map<string, TraceEntryLike>([
    ['toolu_0', readTrace('toolu_0', 'src/sum.ts', 40) as TraceEntryLike],
  ]);
  slideToolResults(messages, { keepFull: 2, slack: 2 }, traces);
  const byId = new Map(messages.filter(m => m.role === 'tool').map(m => [m.toolCallId, m]));
  assert.equal(
    byId.get('toolu_0')?.content,
    '[older result, output not kept] read_file src/sum.ts L1-40 ✓',
    'stored trace gives the precise digest'
  );
  assert.match(String(byId.get('cmd_1')?.content), /FAIL sum\.test\.ts/, 'latest error kept');
  assert.match(String(byId.get('later_0')?.content), /^\[older result/);
  assert.equal(byId.get('later_5')?.content, JSON.stringify({ success: true, result: 'later_5' }));

  // Once a newer failure exists, the older one is digested with its exit code.
  messages.push(
    ...loopRound(
      ['cmd_2'],
      () => JSON.stringify({ success: false, exit_code: 1, result: '', error: 'boom' }),
      true
    )
  );
  for (let r = 0; r < 4; r++) {
    messages.push(...loopRound([`last_${r}`], id => JSON.stringify({ success: true, result: id })));
  }
  slideToolResults(messages, { keepFull: 2, slack: 2 });
  const after = new Map(messages.filter(m => m.role === 'tool').map(m => [m.toolCallId, m]));
  assert.match(String(after.get('cmd_1')?.content), /^\[older result.*exit=2 ✗ Command failed$/);
  assert.match(String(after.get('cmd_2')?.content), /boom/);
});

test('resume: interrupted turns replay with K, latest results full, ids intact', () => {
  const meta = { taskId: 't1', mode: 'execute', currentStatus: 'execute' };
  const turn = (from: number): Msg => ({
    role: 'assistant',
    content: 'partial report',
    taskId: 't1',
    workflowMode: 'execute',
    workflowStatus: 'execute',
    interruption: 'tool-budget',
    nativeToolTrace: Array.from({ length: 12 }, (_, i) =>
      readTrace(`toolu_${from + i}`, `src/f${from + i}.ts`)
    ),
  });
  const stored: Msg[] = [{ role: 'user', content: 'do it' }, turn(0), turn(12)];
  const resumed = interruptedWorkflowHistory(stored as any, meta);
  assert.equal(resumed.length, 2);
  const replay = replayNativeToolHistory(
    [...resumed, { role: 'user', content: 'Continue' }] as Msg[],
    131072,
    { fullResults: 8 }
  );
  const tools = replay.filter(m => m.role === 'tool');
  assert.equal(tools.length, 24);
  assert.deepEqual(
    tools.map(m => m.toolCallId),
    Array.from({ length: 24 }, (_, i) => `toolu_${i}`)
  );
  assert.equal(tools.filter(m => String(m.content).startsWith('[older result')).length, 16);
  assert.ok(tools.slice(16).every(m => /line 3/.test(String(m.content))));
});

test('long loop: the sliding budget bounds the prompt and nothing is read twice', async t => {
  const previous = { ...process.env };
  t.after(() => {
    for (const key of [
      'AGENT_LOOP_V2_LOT2',
      'AGENT_LOOP_REPLAY_FULL_RESULTS',
      'AGENT_LOOP_INLOOP_FULL_RESULTS',
    ]) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  const files = Array.from({ length: 30 }, (_, i) => `src/m${i}.ts`);

  async function run(env: Record<string, string>) {
    for (const key of ['AGENT_LOOP_V2_LOT2', 'AGENT_LOOP_INLOOP_FULL_RESULTS'])
      delete process.env[key];
    Object.assign(process.env, env);
    const { manager, agent } = await setup();
    const executed: string[] = [];
    manager._processToolCalls = async (_id: string, tools: any[]) =>
      tools.map(tool => {
        executed.push(`${tool.name} ${tool.arguments.path ?? tool.arguments.command}`);
        return tool.name === 'read_file'
          ? {
              toolCallId: tool.id,
              success: true,
              result: `${tool.arguments.path}:\n${numbered(1, 200)}`,
            }
          : {
              toolCallId: tool.id,
              success: true,
              result: 'FAIL m3.test.ts',
              meta: { exitCode: 1 },
            };
      });
    let promptChars = 0;
    let peak = 0;
    let lastPrompt: any[] = [];
    manager._streamAndContinue = async (_a: any, _id: string, messages: any[]) => {
      const size = JSON.stringify(messages).length;
      promptChars += size;
      peak = Math.max(peak, size);
      lastPrompt = structuredClone(messages);
      // Reads a file only when the conversation shows no read of it (digest included).
      const known = new Set<string>();
      for (const m of messages) {
        for (const call of m.toolCalls || [])
          if (call.name === 'read_file') known.add(call.arguments.path);
      }
      const n = messages.filter((m: any) => m.role === 'tool').length;
      if (n === 15) {
        return response('', [
          { id: `cmd_${n}`, name: 'run_command', arguments: { command: 'npm test' } },
        ]);
      }
      const next = files.find(path => !known.has(path));
      if (next)
        return response('', [{ id: `read_${n}`, name: 'read_file', arguments: { path: next } }]);
      return response('All modules read; m3 test fails.');
    };
    await manager.sendMessage(agent.id, 'Audit every module', () => {});
    return { executed, promptChars, peak, lastPrompt };
  }

  const baseline = await run({});
  const sliding = await run({ AGENT_LOOP_V2_LOT2: 'true', AGENT_LOOP_INLOOP_FULL_RESULTS: '4' });
  assert.equal(baseline.executed.length, 31);
  assert.deepEqual(sliding.executed, baseline.executed, 'same calls, no re-read');
  assert.equal(new Set(sliding.executed).size, 31);
  assert.ok(
    sliding.promptChars < baseline.promptChars * 0.5,
    `cumulative prompt ${sliding.promptChars} vs ${baseline.promptChars}`
  );
  assert.ok(sliding.peak < baseline.peak * 0.4, `peak ${sliding.peak} vs ${baseline.peak}`);
  const tools = sliding.lastPrompt.filter((m: any) => m.role === 'tool');
  assert.equal(tools.length, 31, 'every call keeps its result');
  const full = tools.filter((m: any) => !String(m.content).startsWith('[older result'));
  // K + slack, plus the latest error kept in full (exit=1 with success:true).
  assert.ok(full.length <= 4 + 4 + 1, `${full.length} full results`);
  const cmd = tools.find((m: any) => m.toolCallId === 'cmd_15');
  assert.match(String(cmd.content), /"exit_code":1.*FAIL m3\.test\.ts/s);
  await serializeEverywhere(sliding.lastPrompt);
});
