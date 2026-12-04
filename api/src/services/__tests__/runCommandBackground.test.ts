// run_command v2 (ADR sandbox agentic loop, P9): timeout_s, cwd, background
// commands with read_output / kill, and the end-of-task cleanup.
import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import {
  executeTool,
  parseCommandCwd,
  parseTimeoutS,
  RUN_COMMAND_DEFAULT_TIMEOUT_S,
  RUN_COMMAND_MAX_TIMEOUT_S,
} from '../agentTools.js';
import { ExecutionProvider } from '../execution/executionProvider.js';
import { toExecutionToolCall } from '../nativeTools.js';
import { killTaskBackgroundCommands } from '../agentManager/tools/backgroundCleanup.js';

const status = {
  command_id: 'abc123',
  command: 'sleep 600 &',
  state: 'running' as const,
  detached_children: false,
  exit_code: null,
  killed: null,
  runtime_s: 0,
};

function createProvider() {
  const provider = new ExecutionProvider();
  mock.method(provider, 'hasEnvironment', () => true);
  mock.method(provider, 'getProject', () => 'test-project');
  const exec = mock.method(provider, 'exec', async () => ({ stdout: 'ok', stderr: '' }));
  const start = mock.method(provider, 'startBackground', async () => status);
  const read = mock.method(provider, 'readBackgroundOutput', async () => ({
    ...status,
    state: 'exited' as const,
    exit_code: 0,
    output: 'hello\n',
    since: 0,
    next_offset: 6,
    more: false,
    dropped_bytes: 0,
  }));
  const kill = mock.method(provider, 'killBackground', async () => ({
    ...status,
    state: 'exited' as const,
    exit_code: -15,
    killed: 'user',
  }));
  return { provider, exec, start, read, kill };
}

const run = (provider: ExecutionProvider, tool: string, args: Record<string, unknown>) => {
  const call = toExecutionToolCall({ id: '1', name: tool, arguments: args });
  return executeTool(call.tool, call.args, 'test-project', provider, 'agent-1');
};

describe('parseTimeoutS', () => {
  it('defaults to 300s and clamps to 1800s', () => {
    assert.deepEqual(parseTimeoutS(undefined), { seconds: RUN_COMMAND_DEFAULT_TIMEOUT_S });
    assert.deepEqual(parseTimeoutS(''), { seconds: 300 });
    assert.deepEqual(parseTimeoutS('42'), { seconds: 42 });
    assert.deepEqual(parseTimeoutS('99999'), { seconds: RUN_COMMAND_MAX_TIMEOUT_S });
  });
  it('rejects non-positive or non-numeric values', () => {
    for (const bad of ['0', '-5', 'abc']) assert.ok('error' in parseTimeoutS(bad), bad);
  });
});

describe('parseCommandCwd', () => {
  it('accepts project-relative directories', () => {
    assert.deepEqual(parseCommandCwd(undefined), { cwd: '' });
    assert.deepEqual(parseCommandCwd('.'), { cwd: '' });
    assert.deepEqual(parseCommandCwd('frontend/'), { cwd: 'frontend' });
    assert.deepEqual(parseCommandCwd('./a//b/./c'), { cwd: 'a/b/c' });
  });
  it('refuses traversal and absolute paths', () => {
    for (const bad of ['..', '../x', 'a/../../b', 'a\\..\\b', '/etc', '~/x', 'C:\\x', 'a\0b']) {
      assert.ok('error' in parseCommandCwd(bad), bad);
    }
  });
});

describe('run_command v2', () => {
  it('passes timeout_s and cwd to the provider', async () => {
    const { provider, exec } = createProvider();
    const r = await run(provider, 'run_command', {
      command: 'npm test',
      timeout_s: 900,
      cwd: 'api',
    });
    assert.equal(r.success, true);
    assert.deepEqual(exec.mock.calls[0].arguments[2], { timeout: 900_000, cwd: 'api' });
  });

  it('uses the 300s default timeout and no cwd', async () => {
    const { provider, exec } = createProvider();
    await run(provider, 'run_command', { command: 'ls' });
    assert.deepEqual(exec.mock.calls[0].arguments[2], { timeout: 300_000 });
  });

  it('refuses a traversing cwd without running anything', async () => {
    const { provider, exec } = createProvider();
    const r = await run(provider, 'run_command', { command: 'ls', cwd: '../other' });
    assert.equal(r.success, false);
    assert.match(r.error || '', /"\.\." is not allowed/);
    assert.equal(exec.mock.callCount(), 0);
  });

  it('reports an exceeded timeout_s clearly, with exit code 124, and does not retry', async () => {
    const { provider, exec } = createProvider();
    exec.mock.mockImplementation(async () => {
      const err = new Error('Command timed out after 5s and was killed') as Error & {
        stdout: string;
      };
      err.stdout = 'partial output';
      throw err;
    });
    // `git status` is RTK-rewritten: a timeout must not trigger the fallback retry.
    const r = await run(provider, 'run_command', { command: 'git status', timeout_s: 5 });
    assert.equal(r.success, false);
    assert.match(r.error || '', /^exit_code=124: Command timed out after 5s \(timeout_s\)/);
    assert.match(r.error || '', /background: true/);
    assert.match(r.result || '', /partial output/);
    assert.equal(r.meta?.timedOut, true);
    assert.equal(exec.mock.callCount(), 1);
  });

  it('background: true returns a command_id without waiting', async () => {
    const { provider, exec, start } = createProvider();
    const r = await run(provider, 'run_command', {
      command: 'sleep 600 &',
      background: true,
      cwd: 'web',
    });
    assert.equal(r.success, true);
    assert.match(r.result || '', /command_id=abc123/);
    assert.equal(r.meta?.commandId, 'abc123');
    assert.equal(exec.mock.callCount(), 0);
    assert.deepEqual(start.mock.calls[0].arguments, ['agent-1', 'sleep 600 &', { cwd: 'web' }]);
  });

  it('background still goes through the guardrail', async () => {
    const { provider, start } = createProvider();
    const r = await run(provider, 'run_command', { command: 'reboot', background: true });
    assert.equal(r.success, false);
    assert.equal(start.mock.callCount(), 0);
  });
});

describe('read_output / kill', () => {
  it('read_output forwards since and reports state, exit_code and next_offset', async () => {
    const { provider, read } = createProvider();
    const r = await run(provider, 'read_output', { command_id: 'abc123', since: 4 });
    assert.equal(r.success, true);
    assert.deepEqual(read.mock.calls[0].arguments.slice(0, 3), ['agent-1', 'abc123', 4]);
    assert.match(r.result || '', /state=exited\nexit_code=0\nnext_offset=6/);
    assert.match(r.result || '', /hello/);
  });

  it('read_output rejects a bad since', async () => {
    const { provider, read } = createProvider();
    const r = await run(provider, 'read_output', { command_id: 'abc123', since: -1 });
    assert.equal(r.success, false);
    assert.equal(read.mock.callCount(), 0);
  });

  it('kill stops the command', async () => {
    const { provider, kill } = createProvider();
    const r = await run(provider, 'kill', { command_id: 'abc123' });
    assert.equal(r.success, true);
    assert.deepEqual(kill.mock.calls[0].arguments, ['agent-1', 'abc123']);
    assert.match(r.result || '', /state=exited/);
    assert.match(r.result || '', /killed=user/);
  });

  it('surfaces an unknown command_id as a tool error', async () => {
    const { provider, kill } = createProvider();
    kill.mock.mockImplementation(async () => {
      throw new Error("Unknown command_id 'nope'");
    });
    const r = await run(provider, 'kill', { command_id: 'nope' });
    assert.equal(r.success, false);
    assert.match(r.error || '', /Unknown command_id/);
  });
});

describe('killTaskBackgroundCommands', () => {
  it('kills the agent background commands and never throws', async () => {
    const calls: string[] = [];
    await killTaskBackgroundCommands(
      {
        executionManager: {
          killAllBackground: async (id: string) => {
            calls.push(id);
            return 2;
          },
        },
      },
      'agent-1',
      'Test'
    );
    assert.deepEqual(calls, ['agent-1']);
    await killTaskBackgroundCommands(
      {
        executionManager: {
          killAllBackground: async () => {
            throw new Error('runner down');
          },
        },
      },
      'agent-1',
      'Test'
    );
    await killTaskBackgroundCommands({ executionManager: null }, 'agent-1', 'Test');
  });
});
