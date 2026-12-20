import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { promisify } from 'node:util';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CodeIndexService } from '../codeIndexService.js';
import { CodeIndexMirror, matchesProject, type MirrorAgent } from '../codeIndexMirror.js';
import { createCodeIndexMcpServer } from '../codeIndexMcp.js';
import { InMemoryVectorStore } from '../codeSearch/vectorStore.js';
import { codeIndexRoutes } from '../../routes/codeIndex.js';
import { createRouteHarness, harnessUser } from './helpers/routeHarness.js';

/**
 * Code Index runs in the API, agent workspaces on runners: ensure_indexed on
 * "/projects/<owner>/<repo>" must fall back to a server-side mirror of the
 * agent's project, fetched with the agent's token, and other agents must not
 * read that mirror.
 */

const execFileAsync = promisify(execFile);
const GITHUB_URL = 'https://github.com/acme/widgets.git';
const TOKEN = 'gho_secret_token_value';

async function git(cwd: string, ...args: string[]) {
  await execFileAsync('git', ['-C', cwd, ...args]);
}

interface GitCall {
  args: string[];
  env: NodeJS.ProcessEnv;
}

async function withMirror(
  run: (ctx: {
    tempDir: string;
    upstream: string;
    service: CodeIndexService;
    mirror: CodeIndexMirror;
    calls: GitCall[];
    agents: Map<string, MirrorAgent>;
    clock: { now: number };
  }) => Promise<void>
) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-index-mirror-'));
  try {
    // A local repo standing in for github.com/acme/widgets.
    const upstream = path.join(tempDir, 'upstream');
    await fs.mkdir(path.join(upstream, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(upstream, 'src', 'widget.js'),
      'export function buildWidget(name) {\n  return { name };\n}\n'
    );
    await git(upstream, 'init', '-q', '-b', 'main');
    await git(upstream, 'add', '.');
    await git(upstream, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'init');

    const calls: GitCall[] = [];
    const clock = { now: 1_000_000 };
    const agents = new Map<string, MirrorAgent>([
      ['agent-a', { id: 'agent-a', boardId: 'b1', project: 'acme/widgets' }],
      ['agent-b', { id: 'agent-b', boardId: 'b2', project: 'other/thing' }],
    ]);
    const service = new CodeIndexService({
      storageRoot: path.join(tempDir, 'index'),
      allowedRoots: [path.join(tempDir, 'allowed')],
      vectorStoreFactory: async () => new InMemoryVectorStore(),
    });
    const mirror = new CodeIndexMirror(path.join(tempDir, 'mirrors'), {
      getAgent: async id => agents.get(id) || null,
      getCredentials: async agent => (agent.id === 'agent-a' ? { token: TOKEN } : null),
      now: () => clock.now,
      runGit: async (args, env) => {
        calls.push({ args, env });
        const real = args.map(arg => (arg === GITHUB_URL ? upstream : arg));
        const { stdout } = await execFileAsync('git', real, { env });
        return stdout;
      },
    });
    service.addAllowedRoot(mirror.root, { private: true });
    await run({ tempDir, upstream, service, mirror, calls, agents, clock });
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

async function connect(service: CodeIndexService, mirror: CodeIndexMirror, agentId: string) {
  const server = createCodeIndexMcpServer(service, { agentId, mirror });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    return {
      isError: Boolean(result.isError),
      text: (result.content as { text: string }[])[0].text,
    };
  };
  return { client, call };
}

test('matchesProject accepts the full name or the bare repo name, case-insensitively', () => {
  assert.equal(matchesProject('Acme/Widgets', 'acme/widgets'), true);
  assert.equal(matchesProject('Acme/Widgets', 'widgets'), true);
  assert.equal(matchesProject('Acme/Widgets', 'acme'), false);
  assert.equal(matchesProject('Acme/Widgets', 'other/widgets'), false);
  assert.equal(matchesProject('Acme/Widgets', null), false);
});

test('ensure clones the agent project with its token kept out of argv, then reuses it', async () => {
  await withMirror(async ({ mirror, calls, clock, upstream }) => {
    const first = await mirror.ensure('agent-a', { requestedPath: '/projects/acme/widgets' });
    assert.equal(first.project, 'acme/widgets');
    assert.equal(first.refreshed, true);
    assert.equal(first.folder, path.join(mirror.root, 'acme', 'widgets'));
    assert.ok(await fs.stat(path.join(first.folder, 'src', 'widget.js')));

    const clone = calls[0];
    assert.equal(clone.args[0], 'clone');
    assert.ok(
      clone.args.every(arg => !arg.includes(TOKEN)),
      'token must not be in argv'
    );
    assert.ok(!JSON.stringify(clone.args).includes('x-access-token'));
    assert.equal(clone.env.GIT_CONFIG_KEY_0, 'http.extraHeader');
    const header = String(clone.env.GIT_CONFIG_VALUE_0);
    const basic = header.replace('Authorization: Basic ', '');
    assert.equal(Buffer.from(basic, 'base64').toString(), `x-access-token:${TOKEN}`);
    const config = await fs.readFile(path.join(first.folder, '.git', 'config'), 'utf8');
    assert.ok(!config.includes(TOKEN), 'token must not be persisted in .git/config');

    // Within the refresh interval: no git call.
    const callsBefore = calls.length;
    const again = await mirror.ensure('agent-a', { repoName: 'widgets' });
    assert.equal(again.refreshed, false);
    assert.equal(calls.length, callsBefore);

    // After it: fetch + reset picks up a new upstream commit.
    await fs.writeFile(path.join(upstream, 'src', 'extra.js'), 'export const extra = 1;\n');
    await git(upstream, 'add', '.');
    await git(upstream, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'x');
    clock.now += 60_000;
    const refreshed = await mirror.ensure('agent-a', { requestedPath: '/projects/acme/widgets' });
    assert.equal(refreshed.refreshed, true);
    assert.equal(calls.at(-3)?.args.includes('fetch'), true);
    assert.ok(await fs.stat(path.join(refreshed.folder, 'src', 'extra.js')));
  });
});

test('ensure refuses a project other than the agent current one', async () => {
  await withMirror(async ({ mirror, calls }) => {
    await assert.rejects(
      mirror.ensure('agent-a', { requestedPath: '/projects/other/thing' }),
      /can only mirror your current project "acme\/widgets"/
    );
    await assert.rejects(
      mirror.ensure('unknown-agent', { requestedPath: '/projects/acme/widgets' }),
      /no current project/
    );
    assert.equal(calls.length, 0);
  });
});

test('canAccess limits a mirror to the agents of its project', async () => {
  await withMirror(async ({ mirror, tempDir }) => {
    const folder = path.join(mirror.root, 'acme', 'widgets');
    assert.equal(await mirror.canAccess('agent-a', folder), true);
    assert.equal(await mirror.canAccess('agent-b', folder), false);
    assert.equal(await mirror.canAccess(null, folder), false);
    assert.equal(await mirror.canAccess(null, path.join(tempDir, 'allowed')), true);
  });
});

test('Code Index MCP ensure_indexed indexes the mirror of a runner-only project path', async () => {
  await withMirror(async ({ service, mirror }) => {
    const a = await connect(service, mirror, 'agent-a');
    const b = await connect(service, mirror, 'agent-b');
    try {
      const ensured = await a.call('ensure_indexed', {
        path: '/projects/acme/widgets',
        repoName: 'acme/widgets',
      });
      assert.equal(ensured.isError, false, ensured.text);
      assert.match(ensured.text, /server-side mirror of acme\/widgets/);

      const found = await a.call('search_symbols', {
        repoName: 'acme/widgets',
        query: 'buildWidget',
      });
      assert.equal(found.isError, false, found.text);
      assert.match(found.text, /buildWidget/);

      const synced = await a.call('sync', { repoName: 'acme/widgets' });
      assert.equal(synced.isError, false, synced.text);

      // Another project's agent can neither see nor read the mirror.
      const listed = await b.call('list_repos', {});
      assert.match(listed.text, /No indexed repositories/);
      const denied = await b.call('search_symbols', {
        repoName: 'acme/widgets',
        query: 'buildWidget',
      });
      assert.equal(denied.isError, true);
      assert.match(denied.text, /not readable by this agent/);
      const direct = await b.call('ensure_indexed', {
        path: path.join(mirror.root, 'acme', 'widgets'),
      });
      assert.equal(direct.isError, true);
      assert.match(direct.text, /outside allowed roots/);

      // The REST readers hide private roots from non-admins.
      const [repo] = await service.listRepos();
      assert.equal(service.isPrivatePath(repo.rootPath), true);
    } finally {
      await a.client.close();
      await b.client.close();
    }
  });
});

test('without agent context, a missing folder keeps the explicit error', async () => {
  await withMirror(async ({ service, mirror }) => {
    const server = createCodeIndexMcpServer(service, { agentId: null, mirror });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const result = await client.callTool({
        name: 'ensure_indexed',
        arguments: { path: '/projects/acme/widgets' },
      });
      assert.equal(result.isError, true);
      assert.match((result.content as { text: string }[])[0].text, /outside allowed roots/);
    } finally {
      await client.close();
    }
  });
});

test('REST readers hide mirrored repos from non-admins', async () => {
  await withMirror(async ({ service, mirror }) => {
    const mirrored = await mirror.ensure('agent-a', { requestedPath: '/projects/acme/widgets' });
    const repo = await service.indexFolder({ folderPath: mirrored.folder, repoName: 'widgets' });
    const user = createRouteHarness(codeIndexRoutes(service), harnessUser());
    const admin = user.as(harnessUser({ role: 'admin' }));

    assert.deepEqual(await (await user.get('/repos')).json(), []);
    assert.equal((await user.get(`/repos/${repo.id}`)).status, 404);
    assert.equal((await user.get(`/repos/${repo.id}/file-tree`)).status, 404);

    const adminList = (await (await admin.get('/repos')).json()) as { id: string }[];
    assert.deepEqual(
      adminList.map(r => r.id),
      [repo.id]
    );
    assert.equal((await admin.get(`/repos/${repo.id}`)).status, 200);
  });
});
