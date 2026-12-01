import test from 'node:test';
import assert from 'node:assert/strict';
import { RunnerExecutionProvider } from '../execution/runnerExecutionProvider.js';

function runner() {
  const provider = new RunnerExecutionProvider({ baseUrl: 'http://runner', apiKey: 'key' });
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  provider._fetch = async (url: string, init?: RequestInit) => {
    requests.push({ url, body: JSON.parse(String(init?.body || '{}')) });
    return Response.json({ status: 'success' });
  };
  provider.refreshFileTree = async () => {};
  return { provider, requests };
}

test('explicit null revokes cached credentials without a project', async () => {
  const { provider, requests } = runner();
  provider.setGitCredentials('agent', { provider: 'github', token: 'old-token' });
  await provider.installGitCredentials('agent', null);
  assert.equal(provider.gitCredentials.has('agent'), false);
  assert.equal(requests[0]?.body.git_credentials, null);
});

test('revocation bypasses the project ensure TTL', async () => {
  const { provider, requests } = runner();
  await provider.ensureProject('agent', 'owner/repo', 'https://github.com/owner/repo', {
    provider: 'github',
    token: 'old-token',
  });
  await provider.ensureProject('agent', 'owner/repo', 'https://github.com/owner/repo', null);
  assert.equal(requests.length, 2);
  assert.equal(requests[1]?.body.git_credentials, undefined);
  assert.equal(provider.gitCredentials.has('agent'), false);
});

test('runner rejection cannot silently skip revocation', async () => {
  const { provider } = runner();
  provider._fetch = async () => Response.json({ status: 'error' }, { status: 500 });
  await assert.rejects(provider.installGitCredentials('agent', null), /synchronization failed/);
});
