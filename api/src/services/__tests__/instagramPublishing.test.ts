import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  createInstagramReel,
  exchangeInstagramCode,
  getInstagramAccount,
  getInstagramReelStatus,
  instagramAuthorizationUrl,
  publishInstagramReel,
  refreshInstagramToken,
  verifyInstagramPublisher,
} from '../social/instagram.js';

function mockRequests(t: TestContext, ...responses: Response[]) {
  const calls: Request[] = [];
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    calls.push(new Request(url, init));
    const next = responses.shift();
    if (!next) throw new Error('Unexpected request');
    return next;
  });
  return calls;
}

const client = {
  clientId: '123',
  clientSecret: 'test-only-secret',
  redirectUri: 'https://pulsar.example/callback',
  code: 'test-only-code',
};
const accessToken = 'test-only-access-token';
const accountId = '17841234000000001';
const containerId = '17841234000000002';
const mediaId = '17841234000000003';
const videoUrl = 'https://video.example/teaser.mp4';
const caption = 'Destruction en cubes';

test('requests both Instagram publishing permissions with the supplied OAuth state', () => {
  const url = new URL(instagramAuthorizationUrl({ ...client, state: 'random-nonce' }));
  assert.equal(url.origin, 'https://www.instagram.com');
  assert.equal(url.searchParams.get('redirect_uri'), client.redirectUri);
  assert.equal(url.searchParams.get('state'), 'random-nonce');
  assert.equal(
    url.searchParams.get('scope'),
    'instagram_business_basic,instagram_business_content_publish'
  );
  assert.ok(!url.href.includes(client.clientSecret));
});

test('exchanges the code and binds the long-lived token to its professional account', async t => {
  const calls = mockRequests(
    t,
    Response.json({
      data: [
        {
          access_token: 'short',
          permissions: 'instagram_business_basic,instagram_business_content_publish',
        },
      ],
    }),
    Response.json({ access_token: accessToken, expires_in: 5183999 }),
    Response.json({ data: [{ user_id: accountId, username: 'matterworld' }] })
  );
  assert.deepEqual(await exchangeInstagramCode(client), {
    accessToken,
    expiresIn: 5183999,
    accountId,
    username: 'matterworld',
  });
  assert.equal(calls[0].url, 'https://api.instagram.com/oauth/access_token');
  const form = await calls[0].formData();
  assert.equal(form.get('client_secret'), client.clientSecret);
  assert.equal(form.get('code'), client.code);
  assert.equal(form.get('redirect_uri'), client.redirectUri);
  const exchange = new URL(calls[1].url);
  assert.equal(exchange.origin + exchange.pathname, 'https://graph.instagram.com/access_token');
  assert.equal(exchange.searchParams.get('grant_type'), 'ig_exchange_token');
  assert.equal(exchange.searchParams.get('access_token'), 'short');
  assert.equal(calls[2].headers.get('authorization'), `Bearer ${accessToken}`);
  assert.equal(new URL(calls[2].url).searchParams.get('fields'), 'user_id,username');
  assert.ok(calls.every(call => call.redirect === 'error'));
});

test('a partial grant is rejected before persisting or exchanging a token', async t => {
  const calls = mockRequests(
    t,
    Response.json({ access_token: 'short', permissions: ['instagram_business_basic'] })
  );
  await assert.rejects(exchangeInstagramCode(client), /permission was not granted/);
  assert.equal(calls.length, 1);
});

test('refreshes against the unversioned Instagram host and returns the actual lifetime', async t => {
  const calls = mockRequests(t, Response.json({ access_token: 'rotated', expires_in: 5183944 }));
  assert.deepEqual(await refreshInstagramToken({ accessToken }), {
    accessToken: 'rotated',
    expiresIn: 5183944,
  });
  const url = new URL(calls[0].url);
  assert.equal(url.origin + url.pathname, 'https://graph.instagram.com/refresh_access_token');
  assert.equal(url.searchParams.get('grant_type'), 'ig_refresh_token');
  assert.equal(url.searchParams.get('access_token'), accessToken);
});

test('supports direct profile responses and preserves numeric IDs exactly', async t => {
  mockRequests(t, Response.json({ user_id: accountId, id: '111', username: 'matterworld' }));
  assert.deepEqual(await getInstagramAccount({ accessToken }), {
    accountId,
    username: 'matterworld',
  });
});

test('creates a Reel container, reads processing state and publishes the same container', async t => {
  const calls = mockRequests(
    t,
    Response.json({ id: containerId }),
    Response.json({ status_code: 'FINISHED' }),
    Response.json({ id: mediaId })
  );
  assert.equal(
    await createInstagramReel({ accessToken, accountId, videoUrl, caption }),
    containerId
  );
  assert.equal(await getInstagramReelStatus({ accessToken, containerId }), 'FINISHED');
  assert.equal(await publishInstagramReel({ accessToken, accountId, containerId }), mediaId);
  assert.ok(new URL(calls[0].url).pathname.endsWith(`/${accountId}/media`));
  assert.deepEqual(await calls[0].json(), {
    media_type: 'REELS',
    video_url: videoUrl,
    caption,
    share_to_feed: true,
  });
  assert.ok(new URL(calls[1].url).pathname.endsWith(`/${containerId}`));
  assert.equal(new URL(calls[1].url).searchParams.get('fields'), 'status_code');
  assert.ok(new URL(calls[2].url).pathname.endsWith(`/${accountId}/media_publish`));
  assert.deepEqual(await calls[2].json(), { creation_id: containerId });
  assert.ok(
    calls.every(
      call =>
        new URL(call.url).origin === 'https://graph.instagram.com' &&
        call.headers.get('Authorization') === `Bearer ${accessToken}`
    )
  );
});

test('verifies publishing access with read-only profile and quota requests', async t => {
  const calls = mockRequests(
    t,
    Response.json({ user_id: accountId, username: 'matterworld' }),
    Response.json({ data: [{ quota_usage: 0 }] })
  );
  assert.deepEqual(await verifyInstagramPublisher({ accessToken }), {
    accountId,
    username: 'matterworld',
  });
  assert.deepEqual(
    calls.map(call => call.method),
    ['GET', 'GET']
  );
  assert.ok(new URL(calls[1].url).pathname.endsWith(`/${accountId}/content_publishing_limit`));
});

test('returns PUBLISHED for reconciliation after a lost publish response', async t => {
  const calls = mockRequests(t, Response.json({ status_code: 'PUBLISHED' }));
  assert.equal(await getInstagramReelStatus({ accessToken, containerId }), 'PUBLISHED');
  assert.deepEqual(
    calls.map(call => call.method),
    ['GET']
  );
});

test('returns sanitized API errors and never retries an ambiguous publication', async t => {
  const calls = mockRequests(
    t,
    Response.json({ error: { code: 190, message: accessToken } }, { status: 500 })
  );
  await assert.rejects(publishInstagramReel({ accessToken, accountId, containerId }), {
    message: 'Instagram API returned HTTP 500, code 190',
  });
  assert.equal(calls.length, 1);
});

test('rejects invalid target IDs and URLs before sending the token', async t => {
  const calls = mockRequests(t);
  await assert.rejects(
    getInstagramReelStatus({ accessToken, containerId: '../me' }),
    /Invalid Instagram ID/
  );
  await assert.rejects(
    createInstagramReel({ accessToken, accountId, videoUrl: 'file:///private', caption }),
    /HTTPS/
  );
  assert.equal(calls.length, 0);
});
