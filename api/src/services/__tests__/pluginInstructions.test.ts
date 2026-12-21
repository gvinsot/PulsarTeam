// Plugin instructions are written for the sandbox runner (read_file,
// run_command, mcp_call). CLI runners get them reworded for their own tools and
// the Pulsar Gateway's call_mcp_tool; the sandbox wording must stay unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BASIC_TOOLS_CLI_INSTRUCTIONS,
  BASIC_TOOLS_INSTRUCTIONS,
  BUILTIN_SKILLS,
} from '../../data/skills.js';
import { pluginBlock, pluginInstructions, pluginsSection } from '../agentManager/promptSections.js';

const basicTools = BUILTIN_SKILLS.find(s => s.id === 'skill-basic-tools');
const sandboxToolNames = /\b(read_file|edit_file|write_file|run_command|mcp_call)\b/;

test('the sandbox runner keeps every plugin text exactly as written', () => {
  for (const skill of BUILTIN_SKILLS) {
    assert.equal(pluginInstructions(skill), skill.instructions);
    assert.equal(pluginInstructions(skill, false), skill.instructions);
  }
  assert.ok(basicTools);
  assert.equal(basicTools.instructions, BASIC_TOOLS_INSTRUCTIONS);
  assert.match(pluginsSection([basicTools]), /run_command/);
});

test('CLI runners get Basic Tools rules without sandbox tool names', () => {
  assert.ok(basicTools);
  const text = pluginInstructions(basicTools, true);
  assert.equal(text, BASIC_TOOLS_CLI_INSTRUCTIONS);
  assert.doesNotMatch(text, sandboxToolNames);
  assert.match(text, /commit and push/);
  assert.match(pluginBlock(basicTools, true), /\[Basic Tools\]:\n## WORKING RULES/);
});

test('an admin-edited Basic Tools text is kept for CLI runners', () => {
  const edited = { id: 'skill-basic-tools', name: 'Basic Tools', instructions: 'Custom rules.' };
  assert.equal(pluginInstructions(edited, true), 'Custom rules.');
});

test('CLI runners call MCP servers through call_mcp_tool', () => {
  const plugin = {
    id: 'p',
    name: 'P',
    instructions:
      'Call these tools with native mcp_call (server: "OneDrive").\n' +
      '- Start with mcp_call (server: OneDrive; tool: list_files; arguments: {"path": "/"})\n' +
      '- read_file works best with text-based files',
  };
  const text = pluginInstructions(plugin, true);
  assert.doesNotMatch(text, /mcp_call/);
  assert.match(text, /Call these tools with call_mcp_tool \(server: "OneDrive"\)/);
  assert.match(
    text,
    /call_mcp_tool\(\{ server: "OneDrive", tool: "list_files", args: \{"path": "\/"\} \}\)/
  );
  // read_file here is an MCP tool of that server, not the sandbox tool.
  assert.match(text, /read_file works best/);
});

test('no built-in plugin mentions mcp_call once rendered for a CLI runner', () => {
  for (const skill of BUILTIN_SKILLS) {
    assert.doesNotMatch(pluginInstructions(skill, true), /\bmcp_call\b/, skill.id);
  }
});
