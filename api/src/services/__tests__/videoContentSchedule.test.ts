import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const { provision } = await import(
  new URL('../../../scripts/schedule-video-content.mjs', import.meta.url).href
);
const profile = JSON.parse(
  await readFile(
    new URL('../../../../docs/examples/matterworld-campaign.json', import.meta.url),
    'utf8'
  )
);

type Row = {
  id: string;
  title: string;
  text: string;
  boardId: string;
  project: string;
  repoFullName: string;
  templateId?: string;
  recurrence?: Record<string, unknown>;
};
function fakeManagement() {
  const board = {
    id: profile.boardId,
    name: profile.board,
    project_id: profile.projectId,
    columns: [
      { id: 'in_progress', label: 'Studio' },
      { id: 'done', label: 'Fini' },
    ],
  };
  const tasks: Row[] = [];
  const templates: Row[] = [];
  const mutations: string[] = [];
  const boards = [board];
  let interruptAfter = '';
  async function call(name: string, args: Record<string, unknown>) {
    if (name === 'list_boards') return { boards };
    if (name === 'list_task_templates') return { templates };
    if (name === 'search_tasks') return { tasks, total: tasks.length };
    mutations.push(name);
    let result: object;
    if (name === 'create_task') {
      assert.equal(args.status, 'done');
      assert.equal(args.project, profile.project);
      const task: Row = {
        id: 'seed',
        boardId: board.id,
        project: profile.project,
        repoFullName: profile.repository,
        title: String(args.title),
        text: String(args.description),
      };
      tasks.push(task);
      result = { task };
    } else if (name === 'set_task_recurrence') {
      assert.equal(args.task_id, tasks[0].id);
      const template: Row = {
        ...tasks[0],
        id: 'rule',
        recurrence: args.recurrence as Record<string, unknown>,
      };
      tasks[0].templateId = template.id;
      templates.push(template);
      result = { template };
    } else if (name === 'update_task_template') {
      const template = templates[0];
      Object.assign(template, {
        title: args.title,
        text: args.description,
        recurrence: args.recurrence,
      });
      result = { template };
    } else throw new Error(name);
    if (name === interruptAfter) {
      interruptAfter = '';
      throw new Error('Connection interrupted after persistence');
    }
    return result;
  }
  return {
    call,
    mutations,
    tasks,
    templates,
    boards,
    interruptAfter: (name: string) => {
      interruptAfter = name;
    },
  };
}

test('provisions a weekly skip-overlap rule from a terminal setup card and repeats without writes', async () => {
  const mcp = fakeManagement();
  assert.equal((await provision(profile, mcp.call)).action, 'create');
  assert.equal((await provision(profile, mcp.call)).action, 'unchanged');
  assert.deepEqual(mcp.mutations, ['create_task', 'set_task_recurrence', 'update_task_template']);
  assert.deepEqual(mcp.templates[0].recurrence, {
    enabled: true,
    period: 'weekly',
    intervalMinutes: 10080,
    originalStatus: 'in_progress',
    onOverlap: 'skip',
  });
  const changed = { ...profile, instructions: [...profile.instructions, 'Réviser le sous-titre.'] };
  assert.equal((await provision(changed, mcp.call, true)).action, 'update');
  assert.equal(mcp.mutations.length, 3);
  assert.equal((await provision(changed, mcp.call)).action, 'update');
  assert.equal(mcp.templates[0].title, profile.title);
});

test('recovers after losing the response for each write without duplicating a card or rule', async () => {
  for (const write of ['create_task', 'set_task_recurrence', 'update_task_template']) {
    const mcp = fakeManagement();
    mcp.interruptAfter(write);
    await assert.rejects(provision(profile, mcp.call), /interrupted/);
    await provision(profile, mcp.call);
    assert.equal(mcp.tasks.length, 1);
    assert.equal(mcp.templates.length, 1);
    assert.equal(mcp.templates[0].title, profile.title);
    assert.ok(mcp.templates[0].text.includes(profile.instructions[0]));
  }
});

test('dry run is read-only, ambiguous board or rule identity blocks mutations', async () => {
  const mcp = fakeManagement();
  assert.equal((await provision(profile, mcp.call, true)).action, 'create');
  assert.equal(mcp.mutations.length, 0);
  mcp.boards.push({ ...mcp.boards[0], id: 'b2' });
  await assert.rejects(provision({ ...profile, boardId: undefined }, mcp.call), /Plusieurs/);
  assert.equal(mcp.mutations.length, 0);
  mcp.boards.pop();
  await provision(profile, mcp.call);
  mcp.templates[0].project = 'different';
  await assert.rejects(provision(profile, mcp.call), /autre projet/);
  assert.equal(mcp.mutations.length, 3);
});
