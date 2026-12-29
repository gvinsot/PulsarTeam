import { asAgent, asManager } from './helpers/fakeManager.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { toolsMethods } from '../agentManager/tools.js';
import { mcpToolTarget } from '../agentManager/tools/progress.js';
import { toExecutionToolCall } from '../nativeTools.js';

async function run(name: string, args: Record<string, unknown>, success = true) {
  const agent = {
    id: 'a',
    name: 'Sandbox',
    runner: 'sandbox',
    mcpServers: ['mcp-browser', 'files'],
  };
  const thinking: string[] = [];
  let streamed = '';
  let received: unknown;
  const manager = {
    _emit(event: string, payload: { thinking: string }) {
      if (event === 'agent:thinking') thinking.push(payload.thinking);
    },
    executionManager: {
      hasEnvironment: () => true,
      getProject: () => null,
      exec: async () => ({ stdout: 'ok', stderr: '' }),
    },
    mcpManager: {
      servers: new Map([
        ['mcp-browser', { id: 'mcp-browser', name: 'Web Browser' }],
        ['files', { id: 'files', name: 'Files' }],
      ]),
      async callToolByNameForAgent(_server: string, _tool: string, input: unknown) {
        received = input;
        return { success, result: '' };
      },
    },
  };
  const [result] = await toolsMethods._executeToolCall.call(
    asManager(manager),
    {
      agent: asAgent(agent),
      agentId: agent.id,
      call: toExecutionToolCall({ id: 't', name, arguments: args }),
      streamCallback: chunk => {
        streamed += chunk;
      },
      dedup: {},
      depth: 0,
      inFlightTrace: [],
    },
    []
  );
  assert.equal(result.success, success);
  return { streamed, thinking, received };
}

test('sandbox command progress is a Markdown paragraph between two model responses', async () => {
  const command =
    "docker version --format '{{.Server.Version}}' 2>&1 || true\ndocker buildx version";
  const { streamed } = await run('run_command', { command });
  assert.equal(
    'Avant' + streamed + 'Les tests',
    'Avant\n\n✓ Running: ' + command + '\n\nLes tests'
  );
});

test('Web Browser search shows the actual encoded DuckDuckGo URL while running and on completion', async () => {
  const args = { query: 'café & C++' };
  const { streamed, thinking, received } = await run('mcp_call', {
    server: 'Web Browser',
    tool: 'search_web',
    arguments: args,
  });
  const label =
    'MCP: Web Browser → search_web https://html.duckduckgo.com/html/?q=caf%C3%A9+%26+C%2B%2B';
  assert.deepEqual(thinking, [label]);
  assert.equal(streamed, '\n\n✓ ' + label + '\n\n');
  assert.deepEqual(received, args);
});

test('failed crawl shows only the redacted target and passes original arguments to MCP', async () => {
  const args = {
    url: 'https://user:pass@example.org/docs?page=1&%74oken=private&X-Amz-Signature=private#hidden',
    headers: { Authorization: 'secret' },
  };
  const { streamed, thinking, received } = await run(
    'mcp_call',
    {
      server: 'Web Browser',
      tool: 'crawl',
      arguments: args,
    },
    false
  );
  assert.match(streamed, /✗ MCP: Web Browser → crawl https:\/\/example.org\/docs\?page=1/);
  assert.doesNotMatch(streamed + thinking.join(), /user:pass|private|hidden|secret/);
  assert.deepEqual(received, args);
});

test('MCP file operations show paths without exposing file contents', async () => {
  const { streamed, thinking } = await run('mcp_call', {
    server: 'Files',
    tool: 'write_file',
    arguments: { path: 'src/hello world.ts', content: 'private' },
  });
  assert.deepEqual(thinking, ['MCP: Files → write_file src/hello world.ts']);
  assert.equal(streamed, '\n\n✓ MCP: Files → write_file src/hello world.ts\n\n');
  assert.equal(
    mcpToolTarget('index', 'read_file_range', { filePath: 'src/index.ts' }),
    'src/index.ts'
  );
  assert.equal(
    mcpToolTarget('local', 'convert_document', { path: 'in.docx', output_path: 'out.pdf' }),
    'in.docx → out.pdf'
  );
  assert.equal(
    mcpToolTarget('local', 'merge_pdfs', { paths: ['one.pdf', 'two.pdf'], output_path: 'all.pdf' }),
    'one.pdf, two.pdf → all.pdf'
  );
});

test('multiple URLs and missing or unrelated targets are handled without dumping arguments', () => {
  assert.equal(
    mcpToolTarget('mcp-browser', 'crawl_many', { urls: ['https://a.org/1', 'https://b.org/2'] }),
    'https://a.org/1, https://b.org/2'
  );
  assert.equal(mcpToolTarget('other', 'search_web', { query: 'private' }), '');
  assert.equal(mcpToolTarget('files', 'write_file', undefined), '');
  assert.equal(mcpToolTarget('browser', 'crawl', { url: 'javascript:alert(1)' }), '');
});
