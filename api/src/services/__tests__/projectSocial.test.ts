import { strict as assert } from 'node:assert';
import { randomBytes, randomUUID } from 'node:crypto';
import { beforeEach, mock, test } from 'node:test';
import express from 'express';
import { createRouteHarness, harnessUser } from './helpers/routeHarness.js';

const project = randomUUID();
const channel = randomUUID();
const key = '/' + project + '/social';
const settings = { catalogUrl: 'https://example.org/video.json', intervalHours: 48, enabled: true };
process.env.ENCRYPTION_KEY = randomBytes(32).toString('hex');
process.env.APP_ENVIRONMENT = 'qa';

mock.module('../database.js', {
  namedExports: {
    getBoardById: async () => null,
    getBoardShare: async () => null,
    getProjectById: async (id: string) =>
      id === project ? { id: project, name: 'Studio', owner_id: 'owner' } : null,
    // `reader` reaches the project through one of its boards (even with an
    // admin board share), which grants read access but never administration.
    hasProjectBoardAccess: async (id: string, user: string) => id === project && user === 'reader',
  },
});
const statements: { sql: string; values: unknown[] }[] = [];
let locked = true;
let label = '';
let connected = false;
let updatedReview = 1;
const client = {
  async query(sql: string, values: unknown[] = []) {
    statements.push({ sql, values });
    if (sql.includes('pg_try_advisory_xact_lock')) return { rows: [{ id: channel, locked }] };
    if (sql.startsWith('SELECT id, credential'))
      return { rows: [{ id: channel, connected, account_label: label }] };
    return { rows: [], rowCount: updatedReview };
  },
  release() {},
};
mock.module('../database/connection.js', {
  namedExports: { getPool: () => ({ query: client.query, connect: async () => client }) },
});
const instagram = mock.fn(async () => ({ accountId: '765', username: 'studio' }));
mock.module('../social/instagram.js', { namedExports: { verifyInstagramPublisher: instagram } });
const refresh = mock.fn(async () => ({ accessToken: 'temporary' }));
mock.module('../social/youtube.js', {
  namedExports: {
    refreshYouTubeToken: refresh,
    getYouTubeAccount: async () => ({ accountId: 'UCgame', name: 'Game' }),
  },
});
const { registerSocialRoutes } = await import('../../routes/projectSocial.js');
const { configureSocialPreview } = await import('../social/settings.js');
const { decryptString } = await import('../../lib/crypto.js');
const router = express.Router();
registerSocialRoutes(router);
const owner = createRouteHarness(router, harnessUser({ userId: 'owner' }));
const reader = owner.as(harnessUser({ userId: 'reader' }));
const stranger = owner.as(harnessUser({ userId: 'outsider' }));
beforeEach(() => {
  process.env.APP_ENVIRONMENT = 'prod';
  locked = true;
  label = '';
  connected = false;
  updatedReview = 1;
  statements.length = 0;
  instagram.mock.resetCalls();
  refresh.mock.resetCalls();
});

test('project reading and administration are isolated and reject invalid configuration before checking credentials', async () => {
  process.env.APP_ENVIRONMENT = 'qa';
  assert.equal((await stranger.get(key)).status, 403);
  assert.equal(
    (await reader.put(key + '/instagram', { ...settings, credentials: { accessToken: 'secret' } }))
      .status,
    403
  );
  assert.equal((await reader.del(key + '/youtube')).status, 403);
  assert.equal(
    (await reader.post(key + '/youtube/resolve', { clipId: 'clip', decision: 'retry' })).status,
    403
  );
  assert.equal(
    (
      await owner.put(key + '/instagram', {
        ...settings,
        catalogUrl: 'https://127.0.0.1/secret',
        credentials: { accessToken: 'secret' },
      })
    ).status,
    400
  );
  assert.equal(
    (
      await owner.put(key + '/instagram', {
        ...settings,
        credentials: { clientId: 'id', clientSecret: 'secret', refreshToken: 'refresh' },
      })
    ).status,
    400
  );
  assert.equal(instagram.mock.callCount(), 0);
  assert.equal(statements.length, 0);
  assert.deepEqual(await (await reader.get(key)).json(), { channels: [], previewOnly: true });
  assert.deepEqual(statements[0].values, ['qa', project]);
  assert.ok(!statements[0].sql.includes('checkpoint'));
});

test('QA can preview a catalog with no account and rejects credentials before provider calls', async () => {
  process.env.APP_ENVIRONMENT = 'qa';
  assert.equal((await owner.put(key + '/instagram', settings)).status, 200);
  assert.equal(
    (
      await owner.put(key + '/instagram', {
        ...settings,
        credentials: { accessToken: 'test-secret' },
      })
    ).status,
    400
  );
  assert.equal(instagram.mock.callCount(), 0);
});

test('preview configuration reuses the environment-scoped channel and never writes a credential', async () => {
  await assert.rejects(
    configureSocialPreview(project, 'instagram', settings),
    /only be configured on a QA or development instance/
  );
  assert.equal(statements.length, 0);
  process.env.APP_ENVIRONMENT = 'qa';
  await configureSocialPreview(project, 'instagram', {
    ...settings,
    alreadyPublished: ['old-clip'],
  });
  assert.deepEqual(statements.find(q => q.sql.includes('pg_try_advisory_xact_lock'))?.values, [
    'qa',
    project,
    'instagram',
  ]);
  assert.deepEqual(statements.find(q => q.sql.includes('INSERT INTO project_boards'))?.values, [
    project,
    'video_campaign',
  ]);
  const update = statements.find(q => q.sql.includes('SET catalog_url'));
  assert.deepEqual(update?.values.slice(3), [true, null, null]);
  assert.deepEqual(statements.find(q => q.sql.includes('INSERT INTO social_deliveries'))?.values, [
    channel,
    ['old-clip'],
  ]);
  assert.equal(statements.at(-1)?.sql, 'COMMIT');
});

test('connected identities are checked, credentials encrypted and imported IDs scoped to the channel', async () => {
  const response = await owner.put(key + '/instagram', {
    ...settings,
    credentials: { accessToken: 'test-secret' },
    alreadyPublished: ['clip-a'],
  });
  assert.deepEqual(await response.json(), { success: true });
  const update = statements.find(q => q.sql.includes('SET catalog_url'));
  assert(update);
  assert.equal(update.values[5], '@studio (765)');
  assert.deepEqual(JSON.parse(decryptString(String(update.values[4]))), {
    accessToken: 'test-secret',
    accountId: '765',
  });
  assert.deepEqual(statements.find(q => q.sql.includes('pg_try_advisory_xact_lock'))?.values, [
    'prod',
    project,
    'instagram',
  ]);
  assert.deepEqual(statements.find(q => q.sql.includes('INSERT INTO social_deliveries'))?.values, [
    channel,
    ['clip-a'],
  ]);
  assert.equal(statements.at(-1)?.sql, 'COMMIT');
});

test('admin cannot silently replace a publishing identity or enable a disconnected account', async () => {
  label = 'Old name (other-account)';
  assert.equal(
    (
      await owner.put(key + '/youtube', {
        ...settings,
        credentials: { clientId: 'client', clientSecret: 'secret', refreshToken: 'offline' },
      })
    ).status,
    409
  );
  assert.equal(refresh.mock.callCount(), 1);
  assert.equal(statements.at(-1)?.sql, 'ROLLBACK');
  assert.equal((await owner.put(key + '/youtube', settings)).status, 400);
  assert.ok(!statements.some(q => q.sql.startsWith('UPDATE ')));
});

test('mutations respect the worker lock and disconnect keeps receipts', async () => {
  locked = false;
  assert.equal((await owner.del(key + '/instagram')).status, 409);
  assert.equal(statements.at(-1)?.sql, 'ROLLBACK');
  assert.ok(!statements.some(q => q.sql.startsWith('UPDATE')));
  locked = true;
  assert.equal((await owner.del(key + '/instagram')).status, 200);
  const update = statements.find(q => q.sql.startsWith('UPDATE'));
  assert(update?.sql.includes('credential=NULL'));
  assert.ok(!statements.some(q => q.sql.includes('social_deliveries')));
});

test('only reviewed clips are manually retried and their old session is cleared', async () => {
  updatedReview = 0;
  assert.equal(
    (await owner.post(key + '/youtube/resolve', { clipId: 'clip-a', decision: 'retry' })).status,
    409
  );
  updatedReview = 1;
  assert.equal(
    (await owner.post(key + '/youtube/resolve', { clipId: 'clip-a', decision: 'retry' })).status,
    200
  );
  const delivery = statements.find(q => q.sql.includes('UPDATE social_deliveries'));
  assert.ok(delivery?.sql.includes("status='review'"));
  assert.ok(delivery?.sql.includes('checkpoint=NULL'));
  assert.deepEqual(delivery?.values, [channel, 'clip-a', 'pending']);
});
