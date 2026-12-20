import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgentSchema, updateAgentSchema } from '../../schemas/agents.js';
import { createBoardSchema, updateBoardSchema } from '../../schemas/boards.js';
import { BUILTIN_SKILLS } from '../../data/skills.js';
import { BUILTIN_MCP_SERVERS } from '../../data/mcpServers.js';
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

test('PulsarCD Reader keeps existing assignments and pins when the catalogue refreshes', async () => {
  const manager = new SkillManager();
  manager.setMcpResolver(id => BUILTIN_MCP_SERVERS.find(server => server.id === id));
  const id = 'skill-swarm-reader';
  const reader = manager.getById(id);
  assert.ok(reader);
  await manager.seedDefaults([{ ...reader, name: 'Old name', pinned: true }]);
  await manager.seedDefaults(BUILTIN_SKILLS);
  const updated = manager.getById(id);
  assert.ok(updated);
  assert.equal(updated.name, 'PulsarCD Reader');
  assert.match(updated.description, /PulsarCD Reader/);
  assert.deepEqual(updated.mcpServerIds, ['mcp-pulsarcd-read']);
  assert.equal(updated.pinned, true);
});

test('only core rules are pinned by default, pin edits survive reseeding', async () => {
  const manager = new SkillManager();
  // Core working rules and the ask_agent tool must be in every prompt.
  for (const id of ['skill-basic-tools', 'skill-agents-direct-access'])
    assert.equal(manager.getById(id)?.pinned, true, id);
  // Their rules reach the agent through load_skill or the first-call gate.
  for (const id of [
    'skill-delegation',
    'skill-auth-browser',
    'skill-web-browser',
    'skill-gmail',
    'skill-gdrive',
    'skill-onedrive',
    'skill-aws-s3',
    'skill-jira',
    'skill-slack',
    'skill-github',
    'skill-pulsar-team-admin',
    'skill-pulsar-team-insert',
    'skill-code-index',
    'skill-azure-cli',
  ])
    assert.equal(manager.getById(id)?.pinned, false, id);
  for (const skill of BUILTIN_SKILLS) {
    const hasServer = Array.isArray(skill.mcpServerIds) && skill.mcpServerIds.length > 0;
    if (hasServer) assert.notEqual(skill.pinned, true, `${skill.id} has a server to gate`);
  }
  // On demand, its one-line catalogue entry (96 chars max) asks for a load first.
  const azure = manager.getById('skill-azure-cli');
  assert.ok(azure?.description && azure.description.length <= 96);
  assert.match(azure.description, /Load before running any az command/);
  await manager.seedDefaults(BUILTIN_SKILLS);
  await manager.update('skill-code-index', { pinned: true });
  await manager.update('skill-basic-tools', { pinned: false });
  await manager.seedDefaults(BUILTIN_SKILLS);
  assert.equal(manager.getById('skill-code-index')?.pinned, true);
  assert.equal(manager.getById('skill-basic-tools')?.pinned, false);
  assert.equal((await manager.create({ category: 'security' })).pinned, true);
  assert.equal((await manager.create({ pinned: true })).pinned, true);
});
