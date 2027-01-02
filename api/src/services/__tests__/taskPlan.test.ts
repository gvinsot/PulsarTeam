// Persistent per-task plan — the todo_write native tool (agentManager/taskPlan.ts).
// ADR docs/adr-sandbox-agentic-loop-2026-11-06.md, Lot 3 §10. Acceptance: the
// plan is in the system prompt after a forced compaction, and it is reset when
// the agent moves on to the next task.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { makeTaskDbFake } from './helpers/taskDbFake.js';

const realDb = await import('../database.js');
const { rows, exports: taskDb } = makeTaskDbFake();
const saved: string[] = [];
mock.module('../database.js', {
  namedExports: {
    ...realDb,
    ...taskDb,
    saveAgent: async (agent: { id: string }) => {
      saved.push(agent.id);
      return true;
    },
  },
});

const {
  normalizeTodoItems,
  currentTaskPlan,
  setTaskPlan,
  clearStaleTaskPlan,
  taskPlanReminder,
  resolveExecutingTaskId,
} = await import('../agentManager/taskPlan.js');
const { taskPlanSection, TASK_PLAN_SECTION_HEADER } =
  await import('../agentManager/promptSections.js');
const { HANDLERS } = await import('../agentManager/tools/handlers.js');
const { chatMethods } = await import('../agentManager/chat.js');
const { statusMethods } = await import('../agentManager/status.js');
const { NATIVE_TOOL_DEFINITIONS, toExecutionToolCall } = await import('../nativeTools.js');

const AGENT_ID = 'plan-agent';

function seedTask(id: string, extra: Record<string, unknown> = {}) {
  rows.set(id, {
    id,
    text: `Task ${id}`,
    status: 'execute',
    agentId: AGENT_ID,
    assignee: AGENT_ID,
    startedAt: new Date().toISOString(),
    history: [],
    comments: [],
    commits: [],
    ...extra,
  });
}

test.beforeEach(() => {
  rows.clear();
  saved.length = 0;
});

// ── validation ──────────────────────────────────────────────────────────────

test('normalizeTodoItems accepts the documented shape and common status spellings', () => {
  const parsed = normalizeTodoItems([
    { content: ' Read the code ', status: 'done' },
    { content: 'Write the tool', status: 'in-progress' },
    { content: 'Add tests', status: 'completed' },
    { content: 'Push' },
  ]);
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.items, [
    { content: 'Read the code', status: 'done' },
    { content: 'Write the tool', status: 'in_progress' },
    { content: 'Add tests', status: 'done' },
    { content: 'Push', status: 'pending' },
  ]);
  // Some providers serialise nested arrays as a JSON string.
  const fromString = normalizeTodoItems('[{"content":"A","status":"pending"}]');
  assert.ok(fromString.ok);
  assert.equal(fromString.items.length, 1);
  // An empty list is valid: it clears the plan.
  assert.deepEqual(normalizeTodoItems([]), { ok: true, items: [] });
});

test('normalizeTodoItems rejects malformed input with an actionable message', () => {
  for (const [raw, pattern] of [
    [undefined, /must be an array/],
    ['not json', /must be an array/],
    [{ content: 'x' }, /must be an array/],
    [[{ content: '   ', status: 'pending' }], /Item 1 has an empty "content"/],
    [[{ content: 'x', status: 'blocked' }], /invalid status "blocked"/],
    [['x'], /Item 1 must be an object/],
    [Array.from({ length: 51 }, () => ({ content: 'x', status: 'pending' })), /Too many items/],
  ] as const) {
    const parsed = normalizeTodoItems(raw);
    assert.equal(parsed.ok, false);
    if (!parsed.ok) assert.match(parsed.error, pattern);
  }
});

test('todo_write is a native tool whose schema requires the whole item list', () => {
  const def = NATIVE_TOOL_DEFINITIONS.find(t => t.function.name === 'todo_write');
  assert.ok(def);
  assert.deepEqual((def.function.parameters as { required: string[] }).required, ['items']);
  const exec = toExecutionToolCall({
    id: 'c1',
    name: 'todo_write',
    arguments: { items: [{ content: 'A', status: 'pending' }] },
  });
  assert.deepEqual(exec.args, []);
  assert.deepEqual(exec.nativeArguments.items, [{ content: 'A', status: 'pending' }]);
});

// ── keying ─────────────────────────────────────────────────────────────────

test('the plan is shown only for the task it was written for', () => {
  const agent: Record<string, unknown> = {};
  setTaskPlan(agent, 't1', [{ content: 'A', status: 'pending' }]);
  assert.equal(currentTaskPlan(agent, 't1').length, 1);
  assert.deepEqual(currentTaskPlan(agent, 't2'), []);
  assert.deepEqual(currentTaskPlan(agent, null), [], 'a task plan never leaks into chat');
  setTaskPlan(agent, null, [{ content: 'chat step', status: 'pending' }]);
  assert.equal(currentTaskPlan(agent, undefined).length, 1);
  assert.deepEqual(currentTaskPlan(agent, 't1'), [], 'a chat plan never leaks into a task');
  assert.deepEqual(currentTaskPlan({}, 't1'), []);
});

test('clearStaleTaskPlan drops another task plan and keeps the same task plan', () => {
  const agent: Record<string, unknown> = {};
  setTaskPlan(agent, 't1', [{ content: 'A', status: 'done' }]);
  assert.equal(clearStaleTaskPlan(agent, 't1'), false);
  assert.ok(agent.taskPlan);
  assert.equal(clearStaleTaskPlan(agent, 't2'), true);
  assert.equal(agent.taskPlan, undefined);
  assert.equal(clearStaleTaskPlan(agent, 't2'), false);
});

test('resolveExecutingTaskId follows the started active task, then the running action', async () => {
  assert.equal(await resolveExecutingTaskId(AGENT_ID), null);
  seedTask('running', {
    assignee: 'someone-else',
    agentId: 'someone-else',
    actionRunning: true,
    actionRunningAgentId: AGENT_ID,
  });
  assert.equal(await resolveExecutingTaskId(AGENT_ID), 'running');
  seedTask('mine');
  assert.equal(await resolveExecutingTaskId(AGENT_ID), 'mine');
});

// ── rendering ──────────────────────────────────────────────────────────────

test('taskPlanSection renders the checklist, or a hint inside a task', () => {
  const section = taskPlanSection(
    [
      { content: 'Read code', status: 'done' },
      { content: 'Write tool', status: 'in_progress' },
      { content: 'Add tests', status: 'pending' },
    ],
    true
  );
  assert.ok(section.includes(TASK_PLAN_SECTION_HEADER));
  assert.ok(section.includes('1. [x] Read code\n2. [>] Write tool\n3. [ ] Add tests'));
  assert.match(taskPlanSection([], true), /todo_write/);
  assert.equal(taskPlanSection([], false), '');
});

test('the [SYSTEM REMINDER] names the plan progress only when a plan exists', () => {
  const agent: Record<string, unknown> = {};
  assert.equal(taskPlanReminder(agent, 't1'), '');
  setTaskPlan(agent, 't1', [
    { content: 'Read code', status: 'done' },
    { content: 'Write tool', status: 'pending' },
  ]);
  assert.match(taskPlanReminder(agent, 't1'), /1\/2 done, next: Write tool/);
  assert.equal(taskPlanReminder(agent, 't2'), '');
});

// ── todo_write handler ─────────────────────────────────────────────────────

function handlerCtx(agent: any, items: unknown) {
  const emitted: Array<[string, any]> = [];
  const streamed: string[] = [];
  const ctx = {
    mgr: { _emit: (event: string, data: any) => emitted.push([event, data]) },
    agent,
    agentId: agent.id,
    call: { id: 'c1', tool: 'todo_write', args: [], nativeArguments: { items } },
    streamCallback: (s: string) => streamed.push(s),
    dedup: {},
    depth: 0,
  };
  return { ctx, emitted, streamed };
}

test('todo_write stores the plan under the executing task, persists and broadcasts it', async () => {
  seedTask('t1');
  const agent: any = { id: AGENT_ID, name: 'Planner' };
  const { ctx, emitted, streamed } = handlerCtx(agent, [
    { content: 'Read code', status: 'done' },
    { content: 'Write tool', status: 'in_progress' },
  ]);
  const result = await HANDLERS.todo_write(ctx);
  assert.equal(result.success, true);
  assert.match(result.result, /1\/2 done/);
  assert.match(result.result, /2\. \[>\] Write tool/);
  assert.equal(agent.taskPlan.taskId, 't1');
  assert.equal(agent.taskPlan.items.length, 2);
  assert.deepEqual(saved, [AGENT_ID]);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0][0], 'agent:plan');
  assert.equal(emitted[0][1].taskId, 't1');
  assert.match(streamed.join(''), /Plan updated/);

  // Replaces the whole list.
  const second = handlerCtx(agent, [{ content: 'Only step', status: 'pending' }]);
  await HANDLERS.todo_write(second.ctx);
  assert.deepEqual(agent.taskPlan.items, [{ content: 'Only step', status: 'pending' }]);
});

test('todo_write rejects invalid items without touching the stored plan', async () => {
  const agent: any = { id: AGENT_ID, name: 'Planner' };
  setTaskPlan(agent, 't1', [{ content: 'Keep me', status: 'pending' }]);
  const { ctx, emitted } = handlerCtx(agent, 'nope');
  const result = await HANDLERS.todo_write(ctx);
  assert.equal(result.success, false);
  assert.match(result.error, /must be an array/);
  assert.equal(agent.taskPlan.items[0].content, 'Keep me');
  assert.equal(emitted.length, 0);
  assert.equal(saved.length, 0);
});

// ── system prompt injection (acceptance) ───────────────────────────────────

/** Minimal native-loop manager: scripted LLM rounds, messages captured per call. */
function chatHarness(opts: {
  rounds: any[][];
  activeTaskId: string | null;
  onAssemble?: (agent: any) => void;
  onTools?: (agent: any, calls: any[]) => any[];
}) {
  const agent: any = {
    id: AGENT_ID,
    name: 'Planner',
    runner: 'sandbox',
    conversationHistory: [],
    metrics: { totalMessages: 0, totalTokensIn: 0, totalTokensOut: 0 },
  };
  const sentSystemPrompts: string[] = [];
  const manager: any = {
    ...chatMethods,
    agents: new Map([[agent.id, agent]]),
    abortControllers: new Map(),
    _chatLocks: new Map(),
    _taskQueues: new Map(),
    _haltAgentTasks: async () => {},
    stopAgent: statusMethods.stopAgent,
    addActionLog() {},
    _isContextExceededError: () => false,
    _recordLoopMetrics() {},
    setStatus: (_id: string, status: string) => {
      agent.status = status;
    },
    _emit() {},
    resolveLlmConfig: () => ({}),
    _buildSystemPrompt: async () => 'BASE PROMPT',
    async _assembleMessages(a: any, messages: any[]) {
      opts.onAssemble?.(a);
      // What reaches the model after a compaction: summary + recent turns.
      for (const m of a.conversationHistory) messages.push(m);
      messages.push({ role: 'user', content: 'continue' });
      return { managesContext: false, isTaskExecution: true, activeTaskId: opts.activeTaskId };
    },
    _cleanMarkdown: (text: string) => text,
    _parseRateLimitReset: () => null,
    async _streamAndContinue(
      _agent: any,
      id: string,
      messages: any[],
      llmConfig: any,
      streamCallback: any,
      abortController: AbortController
    ) {
      sentSystemPrompts.push(messages.find((m: any) => m.role === 'system')?.content);
      const chunks = opts.rounds.shift();
      assert.ok(chunks, 'unexpected extra LLM call');
      const provider = {
        async *chatStream() {
          yield* chunks;
        },
      };
      const result = await this._consumeStream(provider, messages, {
        agent,
        id,
        useCliRunner: false,
        streamCallback,
        abortController,
        contextTokens: 0,
        activeTaskId: null,
        sessionKey: '_default',
        maxTokens: 1000,
        llmConfig,
        isContinuation: false,
        tools: [],
      });
      return {
        ...result,
        fullResponse: result.text,
        thinkingBuffer: result.thinking,
        durationMs: 1,
      };
    },
    async _processToolCalls(_id: string, calls: any[]) {
      return opts.onTools
        ? opts.onTools(agent, calls)
        : calls.map(c => ({ toolCallId: c.id, tool: c.name, success: true, result: 'ok' }));
    },
  };
  return { agent, manager, sentSystemPrompts };
}

test('the plan is in the system prompt after a forced compaction', async () => {
  const { agent, manager, sentSystemPrompts } = chatHarness({
    rounds: [[{ type: 'text', text: 'Resuming step 2.' }]],
    activeTaskId: 't1',
    onAssemble: a => {
      // Forced compaction: every earlier turn (including the todo_write call
      // and its result) is replaced by a summary that does not mention the plan.
      a.conversationHistory = [
        { role: 'system', type: 'compaction-summary', content: 'Summary: some work happened.' },
      ];
    },
  });
  setTaskPlan(agent, 't1', [
    { content: 'Read code', status: 'done' },
    { content: 'Write tool', status: 'in_progress' },
  ]);
  agent.conversationHistory = [
    { role: 'assistant', content: 'calling todo_write', nativeToolTrace: [{ name: 'todo_write' }] },
  ];

  await manager.sendMessage(agent.id, 'continue', null);

  assert.equal(sentSystemPrompts.length, 1);
  const system = sentSystemPrompts[0];
  assert.ok(system.startsWith('BASE PROMPT'));
  assert.ok(system.includes(TASK_PLAN_SECTION_HEADER));
  assert.ok(system.includes('1. [x] Read code\n2. [>] Write tool'));
  // The plan lives in the prompt, never in the (compactable) history.
  assert.ok(!JSON.stringify(agent.conversationHistory).includes('[>] Write tool'));
});

test('the next task starts without the previous task plan', async () => {
  const { agent, manager, sentSystemPrompts } = chatHarness({
    rounds: [[{ type: 'text', text: 'Starting.' }]],
    activeTaskId: 't2',
  });
  setTaskPlan(agent, 't1', [{ content: 'Old step', status: 'in_progress' }]);

  await manager.sendMessage(agent.id, 'Task ID: t2', null);

  const system = sentSystemPrompts[0];
  assert.ok(!system.includes('Old step'));
  assert.ok(!system.includes(TASK_PLAN_SECTION_HEADER));
  assert.match(system, /todo_write/, 'a task turn still hints at the tool');
});

test('a long running task keeps one summary and its own trace for completion checks', async () => {
  const startedAt = '2026-01-01T01:00:00Z';
  seedTask('t1', { startedAt });
  const { agent, manager } = chatHarness({
    activeTaskId: 't1',
    rounds: [
      [
        {
          type: 'tool_calls',
          toolCalls: [{ id: 'check', name: 'run_command', arguments: { command: 'npm test' } }],
        },
      ],
      [{ type: 'text', text: '   ' }],
    ],
    onTools: () => [{ toolCallId: 'check', success: false, meta: { exitCode: 1 } }],
  });
  const summary = {
    role: 'assistant',
    content: 'summary',
    type: 'compaction-summary',
    timestamp: startedAt,
  };
  agent.conversationHistory = [
    summary,
    { role: 'user', content: 'previous task' },
    ...Array.from({ length: 30 }, () => ({
      role: 'user',
      content: 'current',
      timestamp: startedAt,
    })),
  ];
  await manager.sendMessage(agent.id, 'Run checks', null);
  assert.equal(agent.conversationHistory.length, 33);
  assert.equal(agent.conversationHistory[0], summary);
  assert.equal(agent.conversationHistory[1].content, 'current');
  const last = agent.conversationHistory.at(-1);
  assert.equal(last.content, '(used tools: run_command)');
  assert.equal(last.taskId, 't1');
  const { taskTraceEntries, findLastTestRun } = await import('../agentManager/completionGuard.js');
  assert.equal(findLastTestRun(taskTraceEntries(agent, 't1'))?.failed, true);
  assert.equal(findLastTestRun(taskTraceEntries(agent, 't2')), null);
});

test('a todo_write round refreshes the plan for the next model call of the same turn', async () => {
  const { agent, manager, sentSystemPrompts } = chatHarness({
    rounds: [
      [
        {
          type: 'tool_calls',
          toolCalls: [
            {
              id: 'todo-1',
              name: 'todo_write',
              arguments: { items: [{ content: 'Fresh step', status: 'in_progress' }] },
            },
          ],
        },
      ],
      [{ type: 'text', text: 'Done planning.' }],
    ],
    activeTaskId: 't1',
    onTools: (a, calls) => {
      setTaskPlan(a, 't1', [{ content: 'Fresh step', status: 'in_progress' }]);
      return calls.map(c => ({
        toolCallId: c.id,
        tool: 'todo_write',
        success: true,
        result: 'ok',
      }));
    },
  });

  await manager.sendMessage(agent.id, 'Task ID: t1', null);

  assert.equal(sentSystemPrompts.length, 2);
  assert.ok(!sentSystemPrompts[0].includes('Fresh step'));
  assert.ok(sentSystemPrompts[1].includes('1. [>] Fresh step'));
});
