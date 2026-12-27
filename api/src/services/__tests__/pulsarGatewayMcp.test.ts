/**
 * Pulsar Gateway MCP — task control + dynamic MCP discovery/proxy.
 *
 * Verifies the single always-on gateway: the unified update_task auto-resolves
 * the agent's active task, moves its column and/or marks it finished (routing
 * completion to recordTaskCompletion), list_mcps groups tools (with
 * schemas) by server, and call_mcp_tool gates on the agent's available server
 * set before proxying through mcpManager.callToolByNameForAgent.
 */

import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { makeTaskDbFake } from './helpers/taskDbFake.js';

// Shared in-memory task DB — resolveCurrentTaskId (database.js) and applyTaskUpdate's
// locateTask (database/tasks.js) both read from it; the fake manager seeds it.
const { rows: taskRows, exports: taskDbFake } = makeTaskDbFake();

const BOARD_WORKFLOW = {
  columns: [
    { id: 'backlog', label: 'Backlog' },
    { id: 'in_progress', label: 'In Progress' },
    { id: 'done', label: 'Done' },
  ],
};

// swarmApiMcp.js (imported transitively for applyTaskUpdate) and mcpManager.js
// both import ../database.js; provide just the lookups the gateway exercises.
const BOARDS: Record<string, any> = {
  'board-1': { id: 'board-1', name: 'Default', workflow: BOARD_WORKFLOW, plugins: [] },
};

mock.module('../database.js', {
  namedExports: {
    getBoardById: async (id: string) => BOARDS[id] || null,
    getAllBoards: async () => Object.values(BOARDS),
    // workflow/dependencies.js → configManager.js
    getPool: () => null,
    searchTasks: async () => ({ total: 0, returned: 0, tasks: [] }),
    // resolveCurrentTaskId reads these from database.js
    getTaskById: taskDbFake.getTaskById,
    getTaskByActionRunningAgent: taskDbFake.getTaskByActionRunningAgent,
    getTasksByAssignee: taskDbFake.getTasksByAssignee,
    getActiveTasksByAgent: taskDbFake.getActiveTasksByAgent,
    getActiveTaskForExecutor: taskDbFake.getActiveTaskForExecutor,
    // taskMutations.ts imports these from ../database.js
    saveTaskToDb: taskDbFake.saveTaskToDb,
    updateTaskFields: taskDbFake.updateTaskFields,
    appendTaskComment: taskDbFake.appendTaskComment,
    deleteTaskComment: taskDbFake.deleteTaskComment,
    // mcpHttpHandler now authorizes the X-Agent-Id / X-Board-Id headers through
    // lib/agentAccess.js → middleware/authz.js, which imports these four names
    // from this barrel. They are never called here (the tests drive the tool
    // handlers directly, not the HTTP handler) — they only have to EXIST, or
    // the mocked module fails to instantiate.
    getAgentById: async () => null,
    // lib/agentScope.js → lib/boardAccess.js reads this one to resolve an
    // agent's board scope for the listing tools.
    getBoardsByUser: async () => [],
    getBoardShare: async () => null,
    getProjectById: async () => null,
    hasProjectBoardAccess: async () => false,
  },
});
mock.module('../database/boardRepos.js', {
  namedExports: { getReposForBoard: async () => [] },
});
// applyTaskUpdate's locateTask resolves via database/tasks.js
mock.module('../database/tasks.js', { namedExports: taskDbFake });

const { createPulsarGatewayMcpServer } = await import('../pulsarGatewayMcp.js');

function getToolHandler(server: any, name: string): (args: any) => Promise<any> {
  const reg = server._registeredTools?.[name];
  assert.ok(reg, `tool not registered: ${name}`);
  return reg.handler || reg.callback;
}
const parseResult = (result: any): any => JSON.parse(result.content[0].text);

function makeFakeAgentManager() {
  const agent = {
    id: 'agent-1',
    name: 'Builder',
    boardId: 'board-1',
    skills: [],
    mcpServers: [],
    mcpAuth: {},
  };
  const tasks: any[] = [
    {
      id: 'task-1',
      agentId: 'agent-1',
      text: 'Active task',
      status: 'in_progress',
      boardId: 'board-1',
    },
  ];
  // Seed into the shared DB fake so resolveCurrentTaskId + locateTask find it.
  taskRows.clear();
  for (const t of tasks) taskRows.set(t.id, t);
  const calls: any = { setTaskStatus: [], recordTaskCompletion: [] };

  return {
    agents: new Map([[agent.id, agent]]),
    _isActiveTaskStatus: (s: string) => s === 'in_progress',
    setTaskStatus(agentId: string, taskId: string, status: string) {
      const t = tasks.find(x => x.id === taskId);
      if (t) t.status = status;
      calls.setTaskStatus.push({ agentId, taskId, status });
      return t;
    },
    updateTaskRepo: () => null,
    updateTaskStorage: () => null,
    async recordTaskCompletion(agentId: string, args: any) {
      calls.recordTaskCompletion.push({ agentId, args });
      return { success: true, result: 'done', isTerminal: true, taskId: 'task-1' };
    },
    _calls: calls,
  };
}

function makeFakeMcpManager(extraTools: any[] = []) {
  const calls: any = { callToolByNameForAgent: [] };
  return {
    servers: new Map<string, any>([
      ['mcp-swarm-api', { id: 'mcp-swarm-api', name: 'Swarm API' }],
      ['mcp-github', { id: 'mcp-github', name: 'GitHub' }],
    ]),
    async getToolsForAgent(_ids: string[], _agentId: string, _auth: any) {
      return {
        tools: [
          {
            serverName: 'Swarm API',
            serverId: 'mcp-swarm-api',
            name: 'list_boards',
            description: 'List boards',
            inputSchema: { type: 'object', properties: {} },
          },
          ...extraTools,
        ],
        unavailable: [],
      };
    },
    async callToolByNameForAgent(
      serverName: string,
      toolName: string,
      args: any,
      agentId: string,
      _auth: any,
      boardId: string
    ) {
      calls.callToolByNameForAgent.push({ serverName, toolName, args, agentId, boardId });
      return { success: true, result: `ok:${serverName}:${toolName}`, images: undefined, raw: [] };
    },
    _calls: calls,
  };
}

const fakeSkillManager = { getById: () => null };

test('update_task auto-resolves the active task and moves its column', async () => {
  const am = makeFakeAgentManager();
  const server = createPulsarGatewayMcpServer(
    am as any,
    makeFakeMcpManager() as any,
    fakeSkillManager as any,
    'agent-1',
    'board-1'
  );
  const handler = getToolHandler(server, 'update_task');

  const result = await handler({ status: 'in_progress' });
  const body = parseResult(result);

  assert.notEqual(result.isError, true);
  assert.equal(body.success, true);
  assert.equal(am._calls.setTaskStatus.length, 1);
  assert.equal(am._calls.setTaskStatus[0].taskId, 'task-1');
  assert.equal(am._calls.setTaskStatus[0].status, 'in_progress');
  // No completion intent -> no completion bookkeeping.
  assert.equal(am._calls.recordTaskCompletion.length, 0);
});

test('submit_answer reads the answer file through the runner and delivers it', async () => {
  const { openLlmAnswer, takeLlmAnswer, closeLlmAnswer, llmAnswerFile } =
    await import('../llmAnswers.js');
  const requestId = openLlmAnswer('agent-1');
  const answerFile = llmAnswerFile(requestId);
  // The agent's runner: one file in its HOME, `~/` expanded by the shell.
  const files: Record<string, string> = {
    [`"$HOME"/'pulsar-llm-api/${requestId}.out'`]: 'name = "x"\n',
    "'empty.out'": '',
  };
  const commands: string[] = [];
  const gateway = (agentId: string | null) => {
    const am: any = makeFakeAgentManager();
    am.executionManager = {
      async exec(_agentId: string, command: string) {
        commands.push(command);
        const path = Object.keys(files).find(p => command.includes(p));
        if (command.startsWith('if [ ! -e')) {
          return { stdout: path ? String(Buffer.byteLength(files[path])) : 'MISSING', stderr: '' };
        }
        if (command.startsWith('cat ')) return { stdout: files[path!], stderr: '' };
        return { stdout: '', stderr: '' };
      },
    };
    return createPulsarGatewayMcpServer(
      am,
      makeFakeMcpManager() as any,
      fakeSkillManager as any,
      agentId,
      'board-1'
    );
  };
  const submit = (agentId: string, file_path: string) =>
    getToolHandler(gateway(agentId), 'submit_answer')({ request_id: requestId, file_path });

  const missing = await submit('agent-1', 'nowhere.out');
  assert.match(parseResult(missing).error, /nowhere\.out does not exist/);
  const empty = await submit('agent-1', 'empty.out');
  assert.match(parseResult(empty).error, /is empty/);
  const foreign = await submit('agent-2', answerFile);
  assert.match(parseResult(foreign).error, /not sent to you/);
  assert.equal(takeLlmAnswer(requestId), null);

  const result = await submit('agent-1', answerFile);
  assert.notEqual(result.isError, true);
  assert.equal(takeLlmAnswer(requestId), 'name = "x"\n');
  assert.ok(
    commands.some(c => c === `rm -f "$HOME"/'pulsar-llm-api/${requestId}.out'`),
    'the suggested answer file is removed once delivered'
  );

  closeLlmAnswer(requestId);
  const late = await submit('agent-1', answerFile);
  assert.match(parseResult(late).error, /No API request is waiting/);
});

test('update_task errors with no agent context', async () => {
  const am = makeFakeAgentManager();
  const server = createPulsarGatewayMcpServer(
    am as any,
    makeFakeMcpManager() as any,
    fakeSkillManager as any,
    null,
    null
  );
  const handler = getToolHandler(server, 'update_task');

  const result = await handler({ status: 'done' });
  assert.equal(result.isError, true);
  assert.match(parseResult(result).error, /No agent context/);
});

test('update_task with a comment marks the task finished', async () => {
  const am = makeFakeAgentManager();
  const server = createPulsarGatewayMcpServer(
    am as any,
    makeFakeMcpManager() as any,
    fakeSkillManager as any,
    'agent-1',
    'board-1'
  );
  const handler = getToolHandler(server, 'update_task');

  // No status: pure completion in place (the workflow chain advances the column).
  const result = await handler({ comment: 'shipped', commits: 'a1b2c3d:feat ship it' });
  const body = parseResult(result);

  assert.notEqual(result.isError, true);
  assert.equal(body.success, true);
  assert.equal(body.completed, true);
  assert.equal(am._calls.recordTaskCompletion.length, 1);
  assert.equal(am._calls.recordTaskCompletion[0].agentId, 'agent-1');
  assert.equal(am._calls.recordTaskCompletion[0].args.comment, 'shipped');
  assert.equal(am._calls.recordTaskCompletion[0].args.explicitTaskId, 'task-1');
  assert.equal(am._calls.recordTaskCompletion[0].args.commitsArg, 'a1b2c3d:feat ship it');
  // No status move when only completing.
  assert.equal(am._calls.setTaskStatus.length, 0);
});

test('update_task moves the column AND finishes when given status + comment', async () => {
  const am = makeFakeAgentManager();
  const server = createPulsarGatewayMcpServer(
    am as any,
    makeFakeMcpManager() as any,
    fakeSkillManager as any,
    'agent-1',
    'board-1'
  );
  const handler = getToolHandler(server, 'update_task');

  const result = await handler({ status: 'done', comment: 'all done' });
  const body = parseResult(result);

  assert.equal(body.success, true);
  assert.equal(body.completed, true);
  // Completion runs before the move so the task is still active for commit linking.
  assert.equal(am._calls.recordTaskCompletion.length, 1);
  assert.equal(am._calls.setTaskStatus.length, 1);
  assert.equal(am._calls.setTaskStatus[0].status, 'done');
  // Echo the fields an update can change, never the description or history.
  assert.equal(body.task.id, 'task-1');
  assert.equal(body.task.text, undefined);
  assert.equal(body.task.history, undefined);
  assert.equal(typeof body.task.commits, 'number');
});

test('list_mcps lists names by default and offers signatures or full server schemas', async () => {
  const am = makeFakeAgentManager();
  const server = createPulsarGatewayMcpServer(
    am as any,
    makeFakeMcpManager() as any,
    fakeSkillManager as any,
    'agent-1',
    'board-1'
  );
  const handler = getToolHandler(server, 'list_mcps');

  const result = await handler({});
  assert.doesNotMatch(result.content[0].text, /\n {2}/, 'compact JSON, no indentation');
  const body = parseResult(result);
  assert.equal(body.count, 1);
  assert.equal(body.mcps[0].server, 'Swarm API');
  assert.deepEqual(body.mcps[0].tools, ['list_boards']);
  const signatures = parseResult(await handler({ signatures: true }));
  assert.deepEqual(signatures.mcps[0].tools, ['list_boards({}) - List boards']);
  assert.match(body.hint, /list_mcps\(\{ server, tool \}\)/);
  assert.match(body.hint, /list_mcps\(\{ server \}\)/);
  assert.equal(body.code_search, undefined, 'no Code Index guidance without Code Index');

  const full = parseResult(await handler({ server: 'swarm api' }));
  assert.equal(full.mcps[0].tools[0].name, 'list_boards');
  assert.ok(full.mcps[0].tools[0].input_schema, 'schema available for exact arguments');
  const unknown = await handler({ server: 'GitHub' });
  assert.equal(unknown.isError, true);
  assert.match(parseResult(unknown).error, /not available to you/);
});

test('list_mcps scopes a schema to one tool and rejects missing or unknown selections', async () => {
  const schema = { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] };
  const description = 'Read a board. ' + 'Details. '.repeat(100);
  const server = createPulsarGatewayMcpServer(
    makeFakeAgentManager(),
    makeFakeMcpManager([
      {
        serverName: 'Swarm API',
        serverId: 'mcp-swarm-api',
        name: 'read_board',
        description,
        inputSchema: schema,
      },
    ]),
    fakeSkillManager,
    'agent-1',
    'board-1'
  );
  const list = getToolHandler(server, 'list_mcps');
  const selected = parseResult(await list({ server: 'MCP-SWARM-API', tool: 'read_board' }));
  assert.deepEqual(selected.mcps[0].tools, [
    { name: 'read_board', description, input_schema: schema },
  ]);
  assert.equal((await list({ tool: 'read_board' })).isError, true);
  assert.equal((await list({ server: 'Swarm API', tool: 'unknown' })).isError, true);
  assert.equal((await list({ server: 'GitHub', tool: 'read_board' })).isError, true);
});

test('list_mcps keeps discovery small for large tool catalogues', async () => {
  const tools = Array.from({ length: 100 }, (_, i) => ({
    serverId: 'mcp-demo',
    serverName: 'Demo',
    name: `lookup_${i}`,
    description: 'Look up a resource by its unique identifier.',
    inputSchema: { properties: { id: { type: 'string' } }, required: ['id'] },
  }));
  const server = createPulsarGatewayMcpServer(
    makeFakeAgentManager(),
    makeFakeMcpManager(tools),
    fakeSkillManager,
    'agent-1',
    'board-1'
  );
  const list = getToolHandler(server, 'list_mcps');
  const names = await list({});
  const signatures = await list({ signatures: true });
  assert.deepEqual(
    parseResult(names).mcps[1].tools,
    tools.map(t => t.name)
  );
  assert.ok(names.content[0].text.length < signatures.content[0].text.length / 3);
});

test('list_mcps signatures keep the first sentence of long descriptions', async () => {
  const { toolSignature } = await import('../pulsarGatewayMcp.js');
  const line = toolSignature({
    name: 'search_logs',
    description: '\nSearch the container logs.\n\n## Standard mode\n' + 'x'.repeat(5000),
    input_schema: { properties: { query: { type: 'string' } }, required: ['query'] },
  });
  assert.equal(line, 'search_logs({"query":"<string, required>"}) - Search the container logs.');
  const capped = toolSignature({ name: 't', description: 'y'.repeat(400), input_schema: {} });
  assert.ok(capped.length < 180);
});

test('list_mcps tells agents to prefer Code Index over grep when it is attached', async () => {
  const server = createPulsarGatewayMcpServer(
    makeFakeAgentManager() as any,
    makeFakeMcpManager([
      {
        serverName: 'Code Index',
        serverId: 'mcp-code-index',
        name: 'search_fulltext',
        description: 'Full-text search',
        inputSchema: { type: 'object', properties: {} },
      },
    ]) as any,
    fakeSkillManager as any,
    'agent-1',
    'board-1'
  );
  const body = parseResult(await getToolHandler(server, 'list_mcps')({}));
  assert.equal(body.count, 2);
  assert.match(body.code_search, /INSTEAD of grep/);
  assert.match(body.code_search, /ensure_indexed/);
});

test('call_mcp_tool proxies an available server', async () => {
  const am = makeFakeAgentManager();
  const mm = makeFakeMcpManager();
  const server = createPulsarGatewayMcpServer(
    am as any,
    mm as any,
    fakeSkillManager as any,
    'agent-1',
    'board-1'
  );
  const handler = getToolHandler(server, 'call_mcp_tool');

  const result = await handler({ server: 'Swarm API', tool: 'list_boards', args: {} });
  assert.notEqual(result.isError, true);
  assert.equal(result.content[0].text, 'ok:Swarm API:list_boards');
  assert.equal(mm._calls.callToolByNameForAgent.length, 1);
  assert.equal(mm._calls.callToolByNameForAgent[0].boardId, 'board-1');
});

test('call_mcp_tool blocks a server not in the agent available set', async () => {
  const am = makeFakeAgentManager();
  const mm = makeFakeMcpManager();
  const server = createPulsarGatewayMcpServer(
    am as any,
    mm as any,
    fakeSkillManager as any,
    'agent-1',
    'board-1'
  );
  const handler = getToolHandler(server, 'call_mcp_tool');

  // GitHub is a known server but not attached to this agent or its board.
  const result = await handler({ server: 'GitHub', tool: 'create_issue', args: {} });
  assert.equal(result.isError, true);
  assert.match(parseResult(result).error, /not available to you/);
  assert.equal(mm._calls.callToolByNameForAgent.length, 0);
});

test('CLI agents inherit lazy loading and get the skill rules before a direct call runs', async () => {
  const am = makeFakeAgentManager();
  const agent = am.agents.get('agent-1');
  assert.ok(agent);
  const mm = makeFakeMcpManager();
  const catalogue = {
    getById: () => ({
      id: 'swarm',
      name: 'Swarm',
      instructions: 'Inspect the boards.',
      mcpServerIds: ['mcp-swarm-api'],
    }),
  };
  const { usesLazySkills } = await import('../agentManager/skillLoading.js');
  const original = BOARDS['board-1'];
  BOARDS['board-1'] = { ...original, skillLoading: 'lazy', plugins: ['swarm'] };
  try {
    const lazy = await usesLazySkills(agent);
    assert.equal(lazy, true);
    const server = createPulsarGatewayMcpServer(am, mm, catalogue, agent.id, agent.boardId, lazy);
    const call = getToolHandler(server, 'call_mcp_tool');
    const gated = await call({ server: 'Swarm API', tool: 'list_boards' });
    assert.equal(gated.isError, true);
    assert.match(gated.content[0].text, /NOT executed[\s\S]*Inspect the boards/);
    assert.equal(mm._calls.callToolByNameForAgent.length, 0);
    const result = await call({ server: 'Swarm API', tool: 'list_boards' });
    assert.equal(result.content[0].text, 'ok:Swarm API:list_boards');
    assert.equal(result.content.length, 1);
    assert.equal(mm._calls.callToolByNameForAgent.length, 1);
    const load = getToolHandler(server, 'load_skill');
    assert.match((await load({ id: 'swarm' })).content[0].text, /Inspect the boards/);
  } finally {
    BOARDS['board-1'] = original;
  }
});

test('lazy CLI agents load an assigned skill through the gateway', async () => {
  const am = makeFakeAgentManager();
  const agent = am.agents.get('agent-1');
  assert.ok(agent);
  Object.assign(agent, { skillLoading: 'lazy', skills: ['swarm'] });
  const catalogue = {
    getById: () => ({
      id: 'swarm',
      name: 'Swarm',
      instructions: 'Inspect the boards.',
      mcpServerIds: ['mcp-swarm-api'],
    }),
  };
  const server = createPulsarGatewayMcpServer(am, makeFakeMcpManager(), catalogue, agent.id);
  const load = getToolHandler(server, 'load_skill');
  assert.equal((await load({ id: 'foreign' })).isError, true);
  const result = await load({ id: 'swarm' });
  assert.match(result.content[0].text, /Inspect the boards/);
  assert.match(result.content[0].text, /Swarm API.list_boards/);
  assert.match(result.content[0].text, /call_mcp_tool/);
});

// ── Restricted profile of an external task ──────────────────────────────────
//
// A CLI agent working a task written outside the tenant reaches no MCP server
// and can only update THAT task (security/externalRunProfile.ts). The gateway
// judges it from the agent's persisted profile — and from the running task row,
// because this replica's in-memory agent may be stale.

function confinedGateway(mode: 'profile' | 'db') {
  const am = makeFakeAgentManager();
  const mcp = makeFakeMcpManager();
  const agent = am.agents.get('agent-1');
  assert.ok(agent);
  Object.assign(agent, { skillLoading: 'lazy' });
  if (mode === 'profile') {
    (am.agents.get('agent-1') as any).securityProfile = {
      mode: 'external',
      taskId: 'task-1',
      since: '',
    };
  } else {
    const row = taskRows.get('task-1');
    Object.assign(row, {
      trustLevel: 'approved',
      actionRunning: true,
      actionRunningAgentId: 'agent-1',
    });
  }
  const server = createPulsarGatewayMcpServer(
    am as any,
    mcp as any,
    fakeSkillManager as any,
    'agent-1',
    'board-1'
  );
  return { am, mcp, server };
}

for (const mode of ['profile', 'db'] as const) {
  test(`a confined agent (${mode}) lists no MCP server and cannot call one`, async () => {
    const { mcp, server } = confinedGateway(mode);

    const loaded = await getToolHandler(server, 'load_skill')({ id: 'swarm' });
    assert.equal(loaded.isError, true);
    assert.match(parseResult(loaded).error, /restricted security profile/);
    const listed = parseResult(await getToolHandler(server, 'list_mcps')({}));
    assert.equal(listed.count, 0);
    assert.deepEqual(listed.mcps, []);
    assert.match(listed.hint, /restricted security profile/);
    const detail = await getToolHandler(
      server,
      'list_mcps'
    )({ server: 'Swarm API', tool: 'list_boards' });
    assert.deepEqual(parseResult(detail).mcps, []);

    const called = await getToolHandler(
      server,
      'call_mcp_tool'
    )({
      server: 'GitHub',
      tool: 'create_issue',
      args: {},
    });
    assert.equal(called.isError, true);
    assert.equal(mcp._calls.callToolByNameForAgent.length, 0, 'nothing is proxied');
  });

  test(`a confined agent (${mode}) updates its external task and no other`, async () => {
    const { am, server } = confinedGateway(mode);
    taskRows.set('task-other', {
      id: 'task-other',
      agentId: 'agent-1',
      text: 'Regular work',
      status: 'in_progress',
      boardId: 'board-1',
    });

    const refused = await getToolHandler(
      server,
      'update_task'
    )({
      task_id: 'task-other',
      status: 'done',
    });
    assert.equal(refused.isError, true);
    assert.match(parseResult(refused).error, /Only the external task/);
    assert.equal(am._calls.setTaskStatus.length, 0);

    const ok = await getToolHandler(server, 'update_task')({ status: 'in_progress' });
    assert.notEqual(ok.isError, true, JSON.stringify(ok));
    assert.equal(am._calls.setTaskStatus[0].taskId, 'task-1');
  });
}
