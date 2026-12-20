import test from 'node:test';
import assert from 'node:assert/strict';
import * as skillsModule from '../../data/skills.js';
import * as mcpServersModule from '../../data/mcpServers.js';

// This suite deliberately refuses to name anything in the seed modules: it
// asserts that whichever array a seed file ships still cross-references the MCP
// server seeds, and it probes half a dozen candidate key spellings for the
// reference. So the modules and their entries come in as `unknown` and every
// field is checked before it is read, which is what the code already did by
// hand with `?.` and `typeof`.
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function firstArrayExport(mod: unknown): unknown[] {
  const moduleExports: Record<string, unknown> = isRecord(mod) ? mod : {};
  if (Array.isArray(moduleExports.default)) {
    return moduleExports.default;
  }

  for (const value of Object.values(moduleExports)) {
    if (Array.isArray(value)) {
      return value;
    }
  }

  throw new Error('Could not find array export');
}

function collectServerRefs(skill: unknown): string[] {
  const refs = new Set<string>();
  const entry: Record<string, unknown> = isRecord(skill) ? skill : {};

  for (const key of ['mcpServerId', 'defaultMcpServerId', 'serverId', 'mcpId', 'mcpServer']) {
    const value = entry[key];
    if (typeof value === 'string' && value.trim()) {
      refs.add(value.trim());
    }
  }

  for (const key of ['mcpServerIds', 'defaultMcpServerIds', 'mcpServers', 'serverIds']) {
    const value = entry[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string' && item.trim()) {
          refs.add(item.trim());
        }
      }
    }
  }

  return [...refs];
}

const skills = firstArrayExport(skillsModule);
const mcpServers = firstArrayExport(mcpServersModule);

test('seeded builtin plugins reference the canonical MCP server ids', () => {
  for (const skillName of [
    'OneDrive',
    'Code Index',
    'PulsarTeam Admin',
    'PulsarTeam Management',
    'PulsarTeam Insert',
    'Authenticated Browser',
  ]) {
    const skill = skills.find(entry => isRecord(entry) && entry.name === skillName);
    assert.ok(skill, `Expected seeded plugin for ${skillName}`);

    const mcpServer = mcpServers.find(entry => isRecord(entry) && entry.name === skillName);
    const mcpServerId = isRecord(mcpServer) && typeof mcpServer.id === 'string' ? mcpServer.id : '';
    assert.ok(mcpServerId, `Expected MCP server seed for ${skillName}`);

    const refs = collectServerRefs(skill);
    assert.ok(refs.length > 0, `${skillName} should declare an MCP server reference in seed data`);
    assert.ok(
      refs.includes(mcpServerId),
      `${skillName} should reference canonical MCP server id "${mcpServerId}", got: ${refs.join(', ') || '(none)'}`
    );
  }
});

test('Authenticated Browser keeps existing assignments while retiring the LinkedIn plugin', async () => {
  const { SkillManager } = await import('../skillManager.js');
  const { MCPManager } = await import('../mcpManager.js');
  const manager = new SkillManager();
  const mcps = new MCPManager();
  manager.setMcpResolver(id => mcps.getById(id));
  const current = manager.getById('skill-auth-browser')!;
  manager.skills.set(current.id, { ...current, name: 'Navigateur authentifié' });
  await manager.seedDefaults(skillsModule.BUILTIN_SKILLS);
  const browser = manager.getById(current.id)!;
  assert.equal(browser.name, 'Authenticated Browser');
  assert.deepEqual(browser.mcpServerIds, ['mcp-auth-browser']);
  assert.equal(manager.getById('skill-linkedin'), null);
  assert.equal(mcps.getById('mcp-linkedin'), null);
  assert.ok(!mcpServersModule.INTERNAL_MCP_SERVERS.has('__internal__linkedin'));
});

test('Management replaces Delegation without breaking existing plugin assignments', async () => {
  const { SkillManager } = await import('../skillManager.js');
  const { MCPManager } = await import('../mcpManager.js');
  const manager = new SkillManager();
  const mcps = new MCPManager();
  manager.setMcpResolver(id => mcps.getById(id));
  manager.skills.set('skill-delegation', {
    id: 'skill-delegation',
    name: 'Delegation & Management',
    description: '',
    builtin: true,
    userConfig: {},
    mcpServerIds: ['mcp-swarm-api'],
    mcps: [{ id: 'mcp-swarm-api', name: 'Swarm API', url: '__internal__swarm_api' }] as any,
  });
  await manager.seedDefaults(skillsModule.BUILTIN_SKILLS);
  const management = manager.getById('skill-delegation')!;
  assert.equal(management.name, 'PulsarTeam Management');
  assert.deepEqual(management.mcpServerIds, ['mcp-pulsar-team-management']);
  assert.equal(management.mcps[0].remoteAuth, 'api_key');
  assert.equal(management.mcps[0].authMode, 'bearer');
  assert.ok(!manager.getAll().some(p => p.name === 'Delegation & Management'));
});

test('built-in plugin instructions do not duplicate the generated MCP Tools section', () => {
  for (const skill of skillsModule.BUILTIN_SKILLS) {
    const text = skill.instructions;
    // The per-tool "AVAILABLE TOOLS" reference lists were removed: chat.ts
    // already renders every MCP tool with its schema under "--- MCP Tools ---".
    const calls = text.match(/mcp_call \(server: [^"]/g) || [];
    assert.ok(calls.length <= 2, `${skill.id} repeats ${calls.length} mcp_call examples`);
    assert.doesNotMatch(text, /Tools Reference|## AVAILABLE TOOLS/, skill.id);
    // Escaped "\\n" in a single-quoted string used to reach the prompt verbatim.
    assert.ok(!text.includes('\\n'), `${skill.id} contains a literal \\n`);
  }
});

test('seedDefaults refreshes stale built-in instructions stored in the database', async () => {
  const { SkillManager } = await import('../skillManager.js');
  const manager = new SkillManager();
  const github = skillsModule.BUILTIN_SKILLS.find(s => s.id === 'skill-github');
  assert.ok(github);
  manager.skills.set(github.id, { ...github, instructions: 'old tool list' } as any);
  await manager.seedDefaults(skillsModule.BUILTIN_SKILLS);
  const refreshed = manager.getById(github.id);
  assert.equal(refreshed?.instructions, github.instructions);
  assert.match(refreshed?.instructions ?? '', /confirm with the user before creating issues/);
});
