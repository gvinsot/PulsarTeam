import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { setPool } from '../database/connection.js';
import { internalRunnerConfigsRoutes } from '../../routes/internalRunnerConfigs.js';
import { createRouteHarness } from './helpers/routeHarness.js';

test('native CLI credentials are encrypted and scoped by current owner and runner', async t => {
  process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';
  const owner = randomUUID();
  const other = randomUUID();
  const a = randomUUID();
  const b = randomUUID();
  const c = randomUUID();
  const owners = new Map<string, string>([
    [a, owner],
    [b, owner],
    [c, other],
  ]);
  const rows = new Map<string, { version: string; files: string }>();
  setPool({
    async query(sql: string, [runner, agent, user, blob, previous]: string[]) {
      assert.match(sql, /owner_id = \$3/);
      assert.match(sql, /'user'/);
      if (owners.get(agent) !== user) return { rows: [] };
      const key = runner + user;
      const data = rows.get(key);
      if (!blob) return { rows: [{ data }] };
      assert.match(sql, /runner_configs.data->>'version' = \$5/);
      if (data && previous !== data.version) return { rows: [] };
      const version = randomUUID();
      rows.set(key, { ...JSON.parse(blob), version });
      return { rows: [{ version }] };
    },
  } as unknown as Pool);
  t.after(() => setPool(null));

  const api = createRouteHarness(internalRunnerConfigsRoutes());
  const path = (agent: string, runner = 'vibe') => `/${runner}/agents/${agent}/auth`;
  const opts = { headers: { 'X-Owner-Id': owner } };
  const files = { '.env': 'MISTRAL_API_KEY=fake-test-key' };
  const update = { version: null, files };
  assert.equal((await api.get(path(a))).status, 400);
  assert.equal((await api.get(path(a, 'mock'), opts)).status, 400);
  assert.equal((await api.get(path(c), opts)).status, 403);
  const saved = await api.put(path(a), update, opts);
  assert.equal(saved.status, 200);
  const { version } = await saved.json();
  assert.ok(version);
  assert.match(rows.get('vibe' + owner)?.files ?? '', /^enc:v1:/);
  assert.deepEqual(await (await api.get(path(b), opts)).json(), { version, files });
  assert.equal((await api.put(path(b), update, opts)).status, 409);
  for (const response of [
    await api.get(path(b, 'hermes'), opts),
    await api.get(path(c), { headers: { 'X-Owner-Id': other } }),
  ]) {
    assert.deepEqual(await response.json(), { version: null, files: {} });
  }
  owners.set(a, other);
  assert.equal((await api.put(path(a), { version, files: {} }, opts)).status, 409);
  assert.equal((await api.put(path(b), { version, files: {} }, opts)).status, 200);
  assert.deepEqual((await (await api.get(path(b), opts)).json()).files, {});
});
