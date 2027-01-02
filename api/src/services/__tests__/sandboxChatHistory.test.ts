import { deferred } from './helpers/deferred.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { chatMethods } from '../agentManager/chat.js';
import { compactionMethods } from '../agentManager/compaction.js';
import { WsEvents } from '../../ws/events.js';
import { statusMethods } from '../agentManager/status.js';

function harness(rounds: any[][], terminal = false, runner = 'sandbox') {
  const agent: any = {
    id: 'sandbox-history-test',
    name: 'Sandbox',
    runner,
    conversationHistory: [],
    metrics: { totalMessages: 0, totalTokensIn: 0, totalTokensOut: 0 },
  };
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
    setStatus: (_id: string, status: string) => {
      agent.status = status;
    },
    _emit() {},
    resolveLlmConfig: () => ({}),
    _buildSystemPrompt: async () => 'Test system prompt',
    _assembleMessages: async () => ({ managesContext: false, isTaskExecution: false }),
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
      const chunks = rounds.shift();
      assert.ok(chunks, 'unexpected extra LLM call');
      const provider = {
        async *chatStream() {
          yield* chunks;
        },
      };
      const result = await this._consumeStream(provider, messages, {
        agent,
        id,
        useCliRunner: runner !== 'sandbox',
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
    async _processToolCalls(_id: string, calls: any[], callback: any) {
      callback?.('\n✓ read_file\n');
      return calls.map(call => ({
        toolCallId: call.id,
        success: true,
        result: 'file contents',
        isTerminal: terminal,
      }));
    },
  };
  return { agent, manager };
}

const toolCalls = {
  type: 'tool_calls',
  toolCalls: [{ id: 'read-1', name: 'read_file', arguments: { path: 'README.md' } }],
};

test('Sandbox publishes and keeps the first trimmed request estimate across tool rounds', async () => {
  const { agent, manager } = harness([]);
  Object.assign(manager, compactionMethods);
  manager._streamAndContinue = chatMethods._streamAndContinue;
  manager.resolveLlmConfig = () => ({ provider: 'ollama', contextLength: 8192, maxTokens: 1024 });
  manager._activeStreams = new Map([[agent.id, { userMessageId: 'message-1' }]]);
  const events: unknown[] = [];
  manager._emit = (event: string, payload: unknown) => {
    if (event === WsEvents.STREAM_INPUT_TOKENS) events.push(payload);
  };
  const history = 'x'.repeat(24000);
  manager._assembleMessages = async (_agent: unknown, messages: unknown[]) => {
    messages.push({ role: 'assistant', content: history }, { role: 'user', content: 'Bonjour' });
    return { managesContext: false, isTaskExecution: false };
  };
  let calls = 0;
  manager._consumeStream = async (
    _provider: unknown,
    messages: { content: string }[],
    {
      tools,
      contextTokens,
      maxTokens,
    }: { tools: unknown[]; contextTokens: number; maxTokens: number }
  ) => {
    const total =
      Math.ceil(messages.map(m => m.content).join('').length / 3) +
      Math.ceil(JSON.stringify(tools).length / 3);
    assert.ok(total + maxTokens <= 8192, 'tool schemas and output must fit on every request');
    if (++calls === 1) {
      assert.ok(messages[1].content.length < history.length);
      assert.ok(tools.length > 0);
      const inputEstimate = {
        messageTokens: 3,
        contextTokens:
          Math.ceil(messages.map(m => m.content).join('').length / 3) +
          Math.ceil(JSON.stringify(tools).length / 3),
      };
      assert.deepEqual(events, [{ agentId: agent.id, messageId: 'message-1', inputEstimate }]);
      assert.equal(contextTokens, inputEstimate.contextTokens);
    }
    return {
      text: calls === 1 ? '' : 'Done',
      thinking: '',
      finishReason: 'stop',
      inputTokens: 1,
      outputTokens: 1,
      toolCalls: calls === 1 ? toolCalls.toolCalls : [],
    };
  };
  await manager.sendMessage(agent.id, 'Bonjour', null);
  assert.equal(calls, 2);
  assert.equal(events.length, 1);
  const [user, assistant] = JSON.parse(JSON.stringify(agent.conversationHistory));
  assert.deepEqual(events[0], {
    agentId: agent.id,
    messageId: 'message-1',
    inputEstimate: user.inputEstimate,
  });
  assert.equal(assistant.inputEstimate, undefined);
});

test('sandbox history retains all streamed prose, tool progress and reasoning across rounds', async () => {
  const { manager, agent } = harness([
    [
      { type: 'thinking', text: 'Inspecting the files.\n' },
      { type: 'text', text: 'Let me check.\n' },
      toolCalls,
    ],
    [
      { type: 'thinking', text: 'The file confirms it.' },
      { type: 'text', text: 'Here is the answer.' },
    ],
  ]);
  let displayed = '';
  const response = await manager.sendMessage(agent.id, 'Check the file', (text: string) => {
    displayed += text;
  });
  // JSON round-trip represents persisted history reloaded by a new client.
  const entry = JSON.parse(JSON.stringify(agent.conversationHistory.at(-1)));
  assert.equal(response, 'Let me check.\nHere is the answer.');
  assert.equal(entry.content, response);
  assert.equal(entry.displayContent, displayed);
  assert.match(entry.displayContent, /✓ read_file/);
  assert.equal(entry.thinking, 'Inspecting the files.\nThe file confirms it.');
  assert.equal(entry.nativeToolTrace.length, 1);
});

test('Stop releases a native turn waiting on a tool and suppresses its late output', async () => {
  const { manager, agent } = harness([[toolCalls]]);
  const entered = deferred<void>();
  const finish = deferred<never[]>();
  let output = '';
  manager._processToolCalls = async (
    _id: string,
    _calls: unknown[],
    callback: (s: string) => void
  ) => {
    entered.resolve();
    const result = await finish.promise;
    callback('late output');
    return result;
  };
  const turn = manager.sendMessage(agent.id, 'Use tools', (s: string) => {
    output += s;
  });
  await entered.promise;
  manager.stopAgent(agent.id);
  // The tool is still pending: stopping must not wait for its response.
  await assert.rejects(turn, /Agent stopped by user/);
  assert.equal(agent.status, 'idle');
  assert.equal(manager._chatLocks.has(agent.id), false);
  finish.resolve([]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(output, '');
});

test('Stop during a retry delay prevents a new model request', async () => {
  const { manager, agent } = harness([]);
  const retrying = deferred<void>();
  let calls = 0;
  manager._streamAndContinue = async () => {
    calls++;
    throw new Error('connection reset');
  };
  manager.addActionLog = () => retrying.resolve();
  const turn = manager.sendMessage(agent.id, 'Hello', null);
  await retrying.promise;
  manager.stopAgent(agent.id);
  await assert.rejects(turn, /Agent stopped by user/);
  assert.equal(calls, 1);
  assert.equal(agent.status, 'idle');
});

test('an SDK abort error is a user stop and cannot release a newer turn', async () => {
  const { manager, agent } = harness([]);
  manager._streamAndContinue = async () => {
    manager.stopAgent(agent.id);
    const next = new AbortController();
    manager.abortControllers.set(agent.id, next);
    manager._chatLocks.set(agent.id, 'next message');
    agent.status = 'busy';
    throw new DOMException('The operation was aborted', 'AbortError');
  };
  await assert.rejects(manager.sendMessage(agent.id, 'Hello', null), /Agent stopped by user/);
  assert.equal(agent.status, 'busy');
  assert.equal(manager._chatLocks.get(agent.id), 'next message');
  assert.equal(manager.abortControllers.get(agent.id)?.signal.aborted, false);
});

test('tool-only sandbox turns retain their visible output even without a stream subscriber', async () => {
  const { manager, agent } = harness([
    [{ type: 'thinking', text: 'Checking the file.' }, toolCalls],
    [],
  ]);
  await manager.sendMessage(agent.id, 'Check the file', null);
  const entry = agent.conversationHistory.at(-1);
  assert.equal(entry.content, '(used tools: read_file)');
  assert.equal(entry.displayContent, '\n✓ read_file\n');
  assert.equal(entry.thinking, 'Checking the file.');
});

test('terminal tool turns preserve the preceding output without another model call', async () => {
  const { manager, agent } = harness(
    [[{ type: 'thinking', text: 'Work complete.' }, toolCalls]],
    true
  );
  await manager.sendMessage(agent.id, 'Finish', null);
  assert.equal(agent.conversationHistory.at(-1).thinking, 'Work complete.');
  assert.equal(agent.conversationHistory.at(-1).displayContent, '\n✓ read_file\n');
});

test('CLI terminal activity is not copied into sandbox history fields', async () => {
  const { manager, agent } = harness(
    [
      [
        { type: 'thinking', text: 'CLI activity' },
        { type: 'text', text: 'CLI answer' },
      ],
    ],
    false,
    'codex'
  );
  await manager.sendMessage(agent.id, 'Hello', null);
  const entry = agent.conversationHistory.at(-1);
  assert.equal(entry.content, 'CLI answer');
  assert.equal(entry.displayContent, undefined);
  assert.equal(entry.thinking, undefined);
});
