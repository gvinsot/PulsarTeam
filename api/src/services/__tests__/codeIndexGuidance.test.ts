/**
 * The "prefer Code Index over grep" guidance: detection of the server among
 * an agent's MCP tools, the directive text, and the MCP server `instructions`
 * that MCP-native clients (CLI runners) read at initialize.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  CODE_INDEX_PREFERENCE_DIRECTIVE,
  CODE_INDEX_SERVER_INSTRUCTIONS,
  hasCodeIndexTool,
} from '../codeIndexGuidance.js';
import { createCodeIndexMcpServer } from '../codeIndexMcp.js';
import type { CodeIndexService } from '../codeIndexService.js';
import { BUILTIN_SKILLS } from '../../data/skills.js';

test('hasCodeIndexTool matches the Code Index server by id or name only', () => {
  assert.equal(hasCodeIndexTool([]), false);
  assert.equal(hasCodeIndexTool([{ serverId: 'mcp-github', serverName: 'GitHub' }]), false);
  assert.equal(hasCodeIndexTool([{ serverId: 'mcp-code-index', serverName: 'x' }]), true);
  assert.equal(hasCodeIndexTool([{ serverId: 'custom', serverName: 'Code Index' }]), true);
});

test('the directive names the grep habit each Code Index tool replaces', () => {
  assert.match(CODE_INDEX_PREFERENCE_DIRECTIVE, /INSTEAD of grep/);
  for (const tool of [
    'ensure_indexed',
    'search_fulltext',
    'search_symbols',
    'search_semantic',
    'find_files',
    'find_references',
    'get_file_outline',
  ]) {
    assert.ok(CODE_INDEX_PREFERENCE_DIRECTIVE.includes(tool), `directive mentions ${tool}`);
  }
});

test('the Code Index MCP server advertises the guidance as its instructions', async () => {
  // The tools are never called here, so the service is not exercised.
  const server = createCodeIndexMcpServer({} as CodeIndexService);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    assert.equal(client.getInstructions(), CODE_INDEX_SERVER_INSTRUCTIONS);
    const { tools } = await client.listTools();
    const describe = (name: string) => tools.find(t => t.name === name)?.description ?? '';
    assert.match(describe('search_fulltext'), /INSTEAD of grep/);
    assert.match(describe('find_files'), /INSTEAD of find/);
    assert.match(describe('ensure_indexed'), /FIRST/);
  } finally {
    await client.close();
  }
});

test('the built-in Code Index skill makes Code Index the default over grep', () => {
  const skill = BUILTIN_SKILLS.find(s => s.id === 'skill-code-index');
  assert.ok(skill, 'skill-code-index exists');
  assert.match(skill.instructions, /INSTEAD of grep/);
  assert.match(skill.instructions, /search_fulltext/);
});
