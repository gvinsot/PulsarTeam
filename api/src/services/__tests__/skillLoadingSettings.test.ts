import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgentSchema, updateAgentSchema } from '../../schemas/agents.js';
import { createBoardSchema, updateBoardSchema } from '../../schemas/boards.js';
import { BUILTIN_SKILLS } from '../../data/skills.js';
import { SkillManager } from '../skillManager.js';
import { AgentManager } from '../agentManager.js';

test('agent and board modes validate, only agents can clear their override', () => {
  const base = { name: 'A', boardId: '4ba4cf6e-d7b8-4ed1-b57a-dfbef4acc44d' };
  for (const schema of [
    createBoardSchema,
    updateBoardSchema,
    createAgentSchema,
    updateAgentSchema,
  ]) {
    for (const skillLoading of ['eager', 'lazy']) {
      assert.equal(schema.parse({ ...base, skillLoading }).skillLoading, skillLoading);
    }
    assert.equal(schema.safeParse({ ...base, skillLoading: 'auto' }).success, false);
  }
  assert.equal(updateBoardSchema.safeParse({ skillLoading: null }).success, false);
  assert.equal(updateAgentSchema.parse({ skillLoading: null }).skillLoading, null);
});

test('agent CRUD can override a lazy board and return to inheritance', async () => {
  const manager = new AgentManager({ emit() {}, to: () => ({ emit() {} }) }, null, null, null);
  const agent = await manager.create({ name: 'Test', skillLoading: 'lazy' });
  assert.equal(agent.skillLoading, 'lazy');
  assert.equal((await manager.update(agent.id, { skillLoading: 'eager' })).skillLoading, 'eager');
  assert.equal((await manager.update(agent.id, { skillLoading: null })).skillLoading, null);
});

test('core, security and consent rules are pinned by default, explicit pin edits survive reseeding', async () => {
  const manager = new SkillManager();
  for (const id of [
    'skill-basic-tools',
    'skill-delegation',
    'skill-agents-direct-access',
    'skill-auth-browser',
    'skill-web-browser',
    'skill-azure-cli',
    'skill-gmail',
    'skill-gdrive',
    'skill-onedrive',
    'skill-aws-s3',
    'skill-jira',
    'skill-slack',
    'skill-github',
    'skill-pulsar-team-admin',
    'skill-pulsar-team-insert',
  ])
    assert.equal(manager.getById(id)?.pinned, true, id);
  assert.equal(manager.getById('skill-code-index')?.pinned, false);
  await manager.seedDefaults(BUILTIN_SKILLS);
  await manager.update('skill-code-index', { pinned: true });
  await manager.update('skill-github', { pinned: false });
  await manager.seedDefaults(BUILTIN_SKILLS);
  assert.equal(manager.getById('skill-code-index')?.pinned, true);
  assert.equal(manager.getById('skill-github')?.pinned, false);
  assert.equal((await manager.create({ category: 'security' })).pinned, true);
  assert.equal((await manager.create({ pinned: true })).pinned, true);
});
