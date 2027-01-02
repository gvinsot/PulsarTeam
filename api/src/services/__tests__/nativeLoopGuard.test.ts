// Loop detection in the native tool loop (ADR sandbox agentic loop, P10 / Lot 4 §11).
import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentManager } from '../agentManager.js';
import {
  LoopGuard,
  callFingerprint,
  errorFingerprint,
  resolveMaxToolRounds,
} from '../agentManager/loopGuard.js';
import { ToolBudgetReachedError } from '../agentManager/nativeToolHistory.js';
import { LoopMetricsRecorder, summarizeLoopMetrics } from '../agentManager/loopMetrics.js';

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

async function setup(agentConfig: Record<string, unknown> = {}) {
  const manager = new AgentManager(
    { emit() {}, to: () => ({ emit() {} }) },
    null,
    null,
    null
  ) as any;
  const created = await manager.create({ name: 'Looper', runner: 'sandbox', ...agentConfig });
  const agent = manager.agents.get(created.id);
  manager._buildSystemPrompt = async () => 'Do the task.';
  manager.resolveLlmConfig = () => ({ provider: 'mistral', model: 'test', contextLength: 131072 });
  manager._processPostResponseActions = async () => ({ earlyReturn: null });
  const logs: Array<{ type: string; message: string }> = [];
  manager.addActionLog = async (_id: string, type: string, message: string) => {
    logs.push({ type, message });
    return null;
  };
  const calls: any[] = [];
  manager._processToolCalls = async (_id: string, tools: any[]) => {
    calls.push(...tools);
    return tools.map(tool => ({ toolCallId: tool.id, success: true, result: 'same content' }));
  };
  return { manager, agent, calls, logs };
}

test('a fake model repeating read_file(X): re-framed at the 3rd call, turn ended after', async () => {
  const { manager, agent, calls, logs } = await setup();
  const prompts: any[][] = [];
  manager._streamAndContinue = async (
    _a: any,
    _id: string,
    messages: any[],
    _c: any,
    stream: any,
    _abort: any,
    _task: any,
    options: any
  ) => {
    prompts.push(structuredClone(messages));
    if (options?.toolsEnabled === false) {
      stream('I kept reading x.ts; next step is to inspect y.ts.');
      return response('I kept reading x.ts; next step is to inspect y.ts.');
    }
    return response('', [
      { id: `r${calls.length}`, name: 'read_file', arguments: { path: 'src/x.ts' } },
    ]);
  };
  const result = await manager.sendMessage(agent.id, 'Fix the bug', () => {});

  const nudgeIndex = prompts.findIndex(p =>
    p.some((m: any) => typeof m.content === 'string' && m.content.includes('Loop detected'))
  );
  // prompts[0] = first request; prompts[n] follows the n-th tool round.
  assert.equal(nudgeIndex, 3, 're-framing message right after the 3rd identical call');
  const nudge = prompts[3].at(-1);
  assert.equal(nudge.role, 'user');
  assert.match(nudge.content, /read_file \{"path":"src\/x\.ts"\}/);
  assert.match(nudge.content, /report_error/);

  assert.equal(calls.length, 4, 'the 4th repetition ends the turn — no 5th tool round');
  assert.equal(prompts.length, 5, '4 tool rounds + one tool-free final report');
  assert.match(prompts[4].at(-1).content, /repetition continued after the loop warning/);
  assert.match(result, /Boucle détectée/);
  assert.match(result, /inspect y\.ts/);

  const last = agent.conversationHistory.at(-1);
  assert.equal(last.interruption, 'tool-budget');
  assert.equal(last.stopReason, 'loop');
  assert.equal(last.nativeToolTrace.length, 4);
  assert.equal(agent.status, 'idle');
  assert.equal(manager._chatLocks.size, 0);
  assert.deepEqual(
    logs.filter(l => l.type === 'warning').map(l => l.message),
    ['Loop detected — re-framing message sent', 'Loop continued after warning — turn ended']
  );
});

test('a loop stop flags a workflow action as incomplete, like the round budget', async () => {
  const { manager, agent, calls } = await setup();
  manager._streamAndContinue = async (...args: any[]) =>
    args[7]?.toolsEnabled === false
      ? response('Stuck on x.ts.')
      : response('', [{ id: `r${calls.length}`, name: 'read_file', arguments: { path: 'x' } }]);
  await assert.rejects(
    manager.sendMessage(agent.id, 'Work', () => {}, 0, {
      type: 'workflow-action',
      taskId: 'task-a',
      mode: 'decide',
      currentStatus: 'execute',
    }),
    ToolBudgetReachedError
  );
  assert.equal(calls.length, 4);
});

test('loop warnings do not persist arguments or tool errors in the action log', async () => {
  const { manager, agent } = await setup();
  const details: string[] = [];
  manager.addActionLog = async (_id: string, type: string, _message: string, detail: string) => {
    if (type === 'warning') details.push(detail);
  };
  let requests = 0;
  manager._streamAndContinue = async () =>
    ++requests <= 3
      ? response('', [{ id: 'read', name: 'read_file', arguments: { path: 'private-path' } }])
      : response('Stopped');
  manager._processToolCalls = async (_id: string, tools: { id: string }[]) => [
    { toolCallId: tools[0].id, success: false, error: 'private-message' },
  ];
  await manager.sendMessage(agent.id, 'Check');
  assert.equal(details.length, 1);
  assert.match(details[0], /call×3.*error×3/);
  assert.doesNotMatch(details[0], /private/);
});

test('the same error 3 times is re-framed even with different arguments', async () => {
  const { manager, agent, calls } = await setup();
  manager._processToolCalls = async (_id: string, tools: any[]) => {
    calls.push(...tools);
    return tools.map(tool => ({
      toolCallId: tool.id,
      success: false,
      error: `ENOENT: no such file ${tool.arguments.path}`.replace(/file .*/, 'file or directory'),
    }));
  };
  const prompts: any[][] = [];
  manager._streamAndContinue = async (_a: any, _id: string, messages: any[], ...rest: any[]) => {
    prompts.push(structuredClone(messages));
    if (rest[4]?.toolsEnabled === false) return response('Blocked.');
    if (calls.length >= 3) return response('Giving up on that path.');
    return response('', [
      { id: `r${calls.length}`, name: 'read_file', arguments: { path: `p${calls.length}` } },
    ]);
  };
  await manager.sendMessage(agent.id, 'Work', () => {});
  const nudge = prompts[3].at(-1);
  assert.match(nudge.content, /the same error 3 times: read_file → enoent/);
});

test('agent.maxToolRounds sets the round budget', async () => {
  const { manager, agent, calls } = await setup({ maxToolRounds: 6 });
  manager._streamAndContinue = async (...args: any[]) =>
    args[7]?.toolsEnabled === false
      ? response('Partial report.')
      : response('', [
          { id: `r${calls.length}`, name: 'read_file', arguments: { path: `f${calls.length}` } },
        ]);
  const result = await manager.sendMessage(agent.id, 'Audit', () => {});
  assert.equal(calls.length, 6);
  assert.match(result, /Limite atteinte/);
});

test('the LLM config sets the round budget of agents that have none', async () => {
  for (const [own, expected] of [
    [null, 7],
    [5, 5],
  ]) {
    const { manager, agent, calls } = await setup({ maxToolRounds: own, llmConfigId: 'llm' });
    delete manager.resolveLlmConfig; // back to the real one
    manager.llmConfigs.set('llm', {
      provider: 'mistral',
      model: 'test',
      contextSize: 131072,
      maxToolRounds: 7,
    });
    manager._streamAndContinue = async (...args: any[]) =>
      args[7]?.toolsEnabled === false
        ? response('Partial report.')
        : response('', [
            { id: `r${calls.length}`, name: 'read_file', arguments: { path: `f${calls.length}` } },
          ]);
    await manager.sendMessage(agent.id, 'Audit', () => {});
    assert.equal(calls.length, expected);
  }
});

test('resolveMaxToolRounds: default 40, clamped to 5..200', () => {
  assert.equal(resolveMaxToolRounds(undefined), 40);
  assert.equal(resolveMaxToolRounds(null), 40);
  assert.equal(resolveMaxToolRounds('60'), 40);
  assert.equal(resolveMaxToolRounds(60), 60);
  assert.equal(resolveMaxToolRounds(1), 5);
  assert.equal(resolveMaxToolRounds(10_000), 200);
  assert.equal(resolveMaxToolRounds(null, 80), 80);
  assert.equal(resolveMaxToolRounds(20, 80), 20);
});

test('fingerprints ignore key order, whitespace and volatile error details', () => {
  assert.equal(
    callFingerprint('read_file', { path: ' a.ts ', start_line: 1 }),
    callFingerprint('read_file', { start_line: 1, path: 'a.ts', end_line: '' })
  );
  assert.notEqual(
    callFingerprint('read_file', { path: 'a.ts' }),
    callFingerprint('read_file', { path: 'b.ts' })
  );
  assert.equal(
    errorFingerprint('run_command', 'Timed out after 120s (pid 4242)'),
    errorFingerprint('run_command', 'timed out after 300s  (pid 17)')
  );
});

test('a successful write resets the other call counters (test → fix → test is progress)', () => {
  const guard = new LoopGuard();
  const ok = { success: true };
  const test = { name: 'run_command', arguments: { command: 'npm test' }, result: ok };
  const write = (n: number) => ({
    name: 'write_file',
    arguments: { path: 'a.ts', content: `v${n}` },
    result: ok,
  });
  for (let i = 0; i < 5; i++) {
    assert.equal(guard.observeRound([test]).action, 'none');
    assert.equal(guard.observeRound([write(i)]).action, 'none');
  }
  // Re-writing the very same content is still a loop.
  assert.equal(guard.observeRound([write(9)]).action, 'none');
  assert.equal(guard.observeRound([write(9)]).action, 'none');
  assert.equal(guard.observeRound([write(9)]).action, 'nudge');
});

test('loop metrics count re-framings and stops', () => {
  const rec = new LoopMetricsRecorder({ id: 'a', name: 'A' }, false, []);
  rec.recordLoopDetection('nudge');
  rec.recordLoopDetection('stop');
  const entry = rec.entry('tool-budget');
  assert.equal(entry.loopNudges, 1);
  assert.equal(entry.loopStopped, true);
  const summary = summarizeLoopMetrics([entry]);
  assert.equal(summary.loopNudges, 1);
  assert.equal(summary.loopStops, 1);
});
