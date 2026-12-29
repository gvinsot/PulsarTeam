// Prompt caching: system-prompt blocks with cache_control, the history
// breakpoint, cache-aware usage and pricing, and the stable-first order of the
// agent system prompt (services/promptCache.ts).
import { asAgent, asManager } from './helpers/fakeManager.js';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';

const realDb = await import('../database.js');
mock.module('../database.js', {
  namedExports: {
    ...realDb,
    getBoardById: async () => null,
    getTasksByAgent: async () => [
      {
        id: 't1',
        text: 'Fix the login bug',
        status: 'execute',
        updatedAt: new Date().toISOString(),
      },
    ],
  },
});

const {
  PROMPT_CACHE_BOUNDARY,
  splitPromptCacheBoundary,
  anthropicSystemBlocks,
  withHistoryBreakpoint,
  anthropicUsage,
  openAICachedTokens,
  cacheRatesFor,
  priceTokens,
} = await import('../promptCache.js');
const { ClaudeProvider } = await import('../llmProviders.js');
const { chatMethods } = await import('../agentManager/chat.js');

const EPHEMERAL = { type: 'ephemeral' };

test('splitPromptCacheBoundary strips the sentinel and reports the prefix length', () => {
  const split = splitPromptCacheBoundary(`stable${PROMPT_CACHE_BOUNDARY}variable`);
  assert.deepEqual(split, { content: 'stablevariable', cachePrefixLength: 6 });
  assert.deepEqual(splitPromptCacheBoundary('plain'), { content: 'plain' });
  // An empty stable part is no prefix at all.
  assert.deepEqual(splitPromptCacheBoundary(`${PROMPT_CACHE_BOUNDARY}x`), { content: 'x' });
  // Stray extra sentinels never reach the model.
  const twice = splitPromptCacheBoundary(`a${PROMPT_CACHE_BOUNDARY}b${PROMPT_CACHE_BOUNDARY}c`);
  assert.equal(twice.content, 'abc');
  assert.equal(twice.cachePrefixLength, 1);
});

test('anthropicSystemBlocks puts the breakpoint on the stable block only', () => {
  assert.deepEqual(anthropicSystemBlocks('stable rules|today', 12), [
    { type: 'text', text: 'stable rules', cache_control: EPHEMERAL },
    { type: 'text', text: '|today' },
  ]);
  // The whole prompt is stable: a single cached block.
  assert.deepEqual(anthropicSystemBlocks('all stable', 10), [
    { type: 'text', text: 'all stable', cache_control: EPHEMERAL },
  ]);
  // No (valid) prefix: plain string, no breakpoint.
  assert.equal(anthropicSystemBlocks('prompt'), 'prompt');
  assert.equal(anthropicSystemBlocks('prompt', 0), 'prompt');
  assert.equal(anthropicSystemBlocks('prompt', 99), 'prompt');
  assert.equal(anthropicSystemBlocks('prompt', 2.5), 'prompt');
});

test('withHistoryBreakpoint marks the last block and leaves the input untouched', () => {
  const input = [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'hi' },
    { role: 'user', content: 'next' },
  ];
  const out = withHistoryBreakpoint(input);
  assert.deepEqual(out[2], {
    role: 'user',
    content: [{ type: 'text', text: 'next', cache_control: EPHEMERAL }],
  });
  assert.equal(out[0], input[0]);
  assert.equal(input[2].content, 'next');

  const toolTurn = [
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'a', content: 'one' },
        { type: 'tool_result', tool_use_id: 'b', content: 'two' },
      ],
    },
  ];
  const marked = withHistoryBreakpoint(toolTurn)[0].content as Array<Record<string, unknown>>;
  assert.equal(marked[0].cache_control, undefined);
  assert.deepEqual(marked[1].cache_control, EPHEMERAL);
  assert.equal(
    (toolTurn[0].content[1] as Record<string, unknown>).cache_control,
    undefined,
    'input block not mutated'
  );

  // Nothing to mark: returned as is.
  assert.deepEqual(withHistoryBreakpoint([]), []);
  const thinking = [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'x' }] }];
  assert.equal(withHistoryBreakpoint(thinking), thinking);
});

test('usage keeps inputTokens as the full prompt and reports cache counts', () => {
  assert.deepEqual(
    anthropicUsage({
      input_tokens: 50,
      output_tokens: 20,
      cache_read_input_tokens: 3000,
      cache_creation_input_tokens: 400,
    }),
    { inputTokens: 3450, outputTokens: 20, cacheReadTokens: 3000, cacheCreationTokens: 400 }
  );
  assert.deepEqual(anthropicUsage(undefined), {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
  });
  assert.equal(openAICachedTokens({ prompt_tokens_details: { cached_tokens: 1024 } }), 1024);
  assert.equal(openAICachedTokens({ input_tokens_details: { cached_tokens: 256 } }), 256);
  assert.equal(openAICachedTokens({}), 0);
});

test('priceTokens bills cache reads and writes at the vendor rates', () => {
  const claude = cacheRatesFor('anthropic', 'claude-sonnet-4-5');
  assert.deepEqual(claude, { read: 0.1, write: 1.25 });
  assert.deepEqual(cacheRatesFor('My OpenAI', 'gpt-5'), { read: 0.1, write: 1 });
  assert.deepEqual(cacheRatesFor('openai', 'gpt-4o'), { read: 0.5, write: 1 });
  assert.deepEqual(cacheRatesFor('ollama', 'llama3'), { read: 1, write: 1 });
  // $3 / $15 per M: 1000 uncached + 2000 written + 7000 read, 500 out.
  const cost = priceTokens(10_000, 500, 3, 15, { read: 7000, write: 2000 }, claude);
  const expected = (1000 * 3 + 2000 * 3 * 1.25 + 7000 * 3 * 0.1 + 500 * 15) / 1e6;
  assert.ok(Math.abs(cost - expected) < 1e-12);
  // Without cache info the plain formula applies.
  assert.equal(priceTokens(1e6, 1e6, 3, 15), 18);
});

function claudeWithFakeApi() {
  const provider = new ClaudeProvider('test', 'claude-test');
  const requests: Array<Record<string, unknown>> = [];
  // A minimal stand-in for the Messages API cache: the first request writes the
  // marked prefix, any later request with the same system blocks reads it.
  let cachedSystem: string | null = null;
  const create = async (params: Record<string, unknown>) => {
    requests.push(params);
    const blocks = Array.isArray(params.system) ? params.system : [];
    const marked = blocks.find((b: { cache_control?: unknown }) => b.cache_control);
    const prefix = marked ? JSON.stringify(marked) : null;
    const hit = prefix !== null && cachedSystem === prefix;
    if (prefix) cachedSystem = prefix;
    return {
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      usage: {
        input_tokens: 30,
        output_tokens: 5,
        cache_read_input_tokens: hit ? 2000 : 0,
        cache_creation_input_tokens: hit ? 40 : 2000,
      },
    };
  };
  provider.rateLimiter = { schedule: (fn: () => unknown) => fn() };
  mock.method(provider.client.messages, 'create', create);
  return { provider, requests };
}

test('ClaudeProvider sends system blocks and a history breakpoint; turn 2 reads the cache', async () => {
  const { provider, requests } = claudeWithFakeApi();
  const system = { role: 'system', content: 'STABLE RULES\nToday', cachePrefixLength: 12 };
  const turn1 = await provider.chat([system, { role: 'user', content: 'first' }]);
  const turn2 = await provider.chat([
    { ...system, content: 'STABLE RULES\nTomorrow' },
    { role: 'user', content: 'first' },
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: 'second' },
  ]);

  assert.deepEqual(requests[0].system, [
    { type: 'text', text: 'STABLE RULES', cache_control: EPHEMERAL },
    { type: 'text', text: '\nToday' },
  ]);
  const messages = requests[1].messages as Array<{ content: unknown }>;
  assert.deepEqual(messages.at(-1)?.content, [
    { type: 'text', text: 'second', cache_control: EPHEMERAL },
  ]);
  assert.equal(turn1.usage.cacheReadTokens, 0);
  assert.equal(turn1.usage.cacheCreationTokens, 2000);
  assert.ok(turn2.usage.cacheReadTokens > 0, 'second turn reads the cached prefix');
  assert.equal(turn2.usage.inputTokens, 30 + 2000 + 40);
});

test('ClaudeProvider adds no breakpoint to a one-shot call or when caching is off', async () => {
  const { provider, requests } = claudeWithFakeApi();
  await provider.chat([
    { role: 'system', content: 'Summarize.' },
    { role: 'user', content: 'text' },
  ]);
  await provider.chat(
    [
      { role: 'system', content: 'Stable', cachePrefixLength: 6 },
      { role: 'user', content: 'a' },
      { role: 'assistant', content: 'b' },
      { role: 'user', content: 'c' },
    ],
    { promptCache: false }
  );
  for (const request of requests) {
    assert.equal(typeof request.system, 'string');
    assert.doesNotMatch(JSON.stringify(request.messages), /cache_control/);
  }
});

test('the agent system prompt puts stable sections before the cache boundary', async () => {
  const self = {
    agents: new Map(),
    skillManager: null,
    mcpManager: null,
    executionManager: { getFileTree: () => 'src/\n  index.ts' },
    _isActiveTaskStatus: (s: string) => s === 'execute',
  };
  const agent = {
    id: 'a1',
    name: 'Dev',
    role: 'developer',
    instructions: 'Write clean code.',
    project: 'acme/app',
    ragDocuments: [{ id: 'd1', type: 'text', name: 'Glossary', content: 'RAG BODY' }],
    skills: [],
    mcpServers: [],
    conversationHistory: [],
  };
  const prompt = await chatMethods._buildSystemPrompt.call(
    asManager(self),
    asAgent(agent),
    'a1',
    0
  );
  const boundary = prompt.indexOf(PROMPT_CACHE_BOUNDARY);
  assert.ok(boundary > 0, 'boundary present');
  const stable = prompt.slice(0, boundary);
  const variable = prompt.slice(boundary);
  for (const part of [
    'Your name is "Dev"',
    'Write clean code.',
    'PROJECT CONTEXT',
    'Use native tools',
    'Use read_file',
    'PROJECT ROOT',
  ]) {
    assert.ok(stable.includes(part), `stable part has ${part}`);
  }
  for (const part of ["Today's date is", 'RAG BODY', 'Fix the login bug']) {
    assert.ok(variable.includes(part), `variable part has ${part}`);
    assert.ok(!stable.includes(part), `stable part has no ${part}`);
  }
  assert.equal(prompt.split(PROMPT_CACHE_BOUNDARY).length, 2, 'exactly one boundary');
});
