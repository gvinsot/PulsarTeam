import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import {
  getYouTubePublication,
  publishYouTube,
  refreshYouTubeToken,
  YouTubeSessionExpiredError,
} from '../social/youtube.js';

const session =
  'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=test';
const input = {
  accessToken: 'test-token',
  video: new Blob(['0123456789']),
  title: 'MatterWorld',
  description: 'A game clip',
  saveSession: async () => {},
};
const receipt = (privacyStatus = 'public') =>
  Response.json({ id: 'clip123', status: { privacyStatus } }, { status: 201 });

describe('YouTube publisher', () => {
  it('keeps an upload receipt even if processing was rejected', async t => {
    t.mock.method(globalThis, 'fetch', async () =>
      Response.json({
        id: 'clip123',
        status: { uploadStatus: 'rejected', privacyStatus: 'private' },
      })
    );
    assert.equal((await publishYouTube({ ...input, sessionUrl: session })).id, 'clip123');
  });

  it('confirms only a processed public video from the saved receipt', async t => {
    const queries = [
      { status: 'processed', privacy: 'public', expected: 'published' },
      { status: 'uploaded', privacy: 'public', expected: 'processing' },
      { status: 'processed', privacy: 'unlisted', expected: 'review' },
      { status: 'uploaded', privacy: 'private', expected: 'review' },
      { status: 'failed', privacy: 'public', expected: 'review' },
      { status: 'deleted', privacy: 'public', expected: 'review' },
      { status: 'rejected', privacy: 'public', expected: 'review' },
      { status: 'missing', privacy: 'public', expected: 'review' },
    ];
    let reply: unknown = {};
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const request = new URL(url);
      assert.equal(request.origin, 'https://www.googleapis.com');
      assert.equal(request.pathname, '/youtube/v3/videos');
      assert.equal(request.searchParams.get('id'), 'clip123');
      assert.equal(request.searchParams.get('part'), 'status');
      assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer token');
      return Response.json(reply);
    });
    const saved = { accessToken: 'token', id: 'clip123' };
    for (const q of queries) {
      reply = {
        items:
          q.status === 'missing'
            ? []
            : [{ id: saved.id, status: { uploadStatus: q.status, privacyStatus: q.privacy } }],
      };
      assert.equal(await getYouTubePublication(saved), q.expected);
    }
    reply = {
      items: [{ id: 'different', status: { uploadStatus: 'processed', privacyStatus: 'public' } }],
    };
    assert.equal(await getYouTubePublication(saved), 'review');
    reply = null;
    await assert.rejects(getYouTubePublication(saved), /invalid response/);
  });
  it('saves the upload session before sending bytes and trusts the returned visibility', async t => {
    const events: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      assert.equal(headers.get('authorization'), 'Bearer test-token');
      assert.equal(init.redirect, 'manual');
      events.push(String(init.method));
      if (init.method === 'POST') {
        assert.equal(headers.get('x-upload-content-length'), '10');
        const data = JSON.parse(String(init.body));
        assert.equal(data.status.privacyStatus, 'public');
        assert.equal(data.snippet.title, 'MatterWorld');
        return new Response(null, { headers: { Location: session } });
      }
      assert.equal(url, session);
      assert.equal(headers.get('content-range'), 'bytes 0-9/10');
      assert(init.body instanceof Blob);
      assert.equal(await init.body.text(), '0123456789');
      return receipt('private');
    });
    const result = await publishYouTube({
      ...input,
      saveSession: async url => {
        assert.equal(url, session);
        events.push('persist');
      },
    });
    assert.deepEqual(events, ['POST', 'persist', 'PUT']);
    assert.deepEqual(result, {
      id: 'clip123',
      url: 'https://www.youtube.com/watch?v=clip123',
      privacyStatus: 'private',
    });
  });

  it('uploads only remaining bytes after a restart', async t => {
    const ranges: (string | null)[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      assert.equal(url, session);
      ranges.push(new Headers(init.headers).get('content-range'));
      if (!init.body) return new Response(null, { status: 308, headers: { Range: 'bytes=0-3' } });
      assert(init.body instanceof Blob);
      assert.equal(await init.body.text(), '456789');
      return receipt();
    });
    assert.equal((await publishYouTube({ ...input, sessionUrl: session })).id, 'clip123');
    assert.deepEqual(ranges, ['bytes */10', 'bytes 4-9/10']);
  });

  it('recovers a lost successful response without uploading again', async t => {
    const mock = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      assert.equal(init.method, 'PUT');
      assert.equal(init.body, undefined);
      return receipt();
    });
    assert.equal((await publishYouTube({ ...input, sessionUrl: session })).id, 'clip123');
    assert.equal(mock.mock.callCount(), 1);
  });

  it('requires reconciliation when the saved session expired', async t => {
    const mock = t.mock.method(
      globalThis,
      'fetch',
      async () => new Response(null, { status: 404 })
    );
    await assert.rejects(
      publishYouTube({ ...input, sessionUrl: session }),
      YouTubeSessionExpiredError
    );
    assert.equal(mock.mock.callCount(), 1);
  });

  it('rejects foreign upload destinations both from storage and from Location', async t => {
    const foreign = session.replace('www.googleapis.com', 'example.org');
    const mock = t.mock.method(
      globalThis,
      'fetch',
      async () => new Response(null, { headers: { Location: foreign } })
    );
    await assert.rejects(
      publishYouTube({ ...input, sessionUrl: foreign }),
      /Invalid YouTube upload session/
    );
    assert.equal(mock.mock.callCount(), 0);
    await assert.rejects(publishYouTube(input), /Invalid YouTube upload session/);
    assert.equal(mock.mock.callCount(), 1);
  });

  it('never transfers video when the durable checkpoint fails', async t => {
    const mock = t.mock.method(
      globalThis,
      'fetch',
      async () => new Response(null, { headers: { Location: session } })
    );
    await assert.rejects(
      publishYouTube({
        ...input,
        saveSession: async () => {
          throw new Error('db offline');
        },
      }),
      /db offline/
    );
    assert.equal(mock.mock.callCount(), 1);
  });

  it('refreshes with the original OAuth client and excludes credentials from errors', async t => {
    let revoked = false;
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      assert.equal(url, 'https://oauth2.googleapis.com/token');
      assert(init.body instanceof URLSearchParams);
      assert.equal(init.body.get('grant_type'), 'refresh_token');
      assert.equal(init.body.get('refresh_token'), 'long-lived');
      assert.equal(init.body.get('client_secret'), 'test-secret');
      return revoked
        ? Response.json(
            { error: 'invalid_grant', error_description: 'contains tokens' },
            { status: 400 }
          )
        : Response.json({ access_token: 'renewed', expires_in: 3600 });
    });
    const config = {
      clientId: 'test-client',
      clientSecret: 'test-secret',
      refreshToken: 'long-lived',
    };
    assert.deepEqual(await refreshYouTubeToken(config), {
      accessToken: 'renewed',
      expiresIn: 3600,
    });
    revoked = true;
    await assert.rejects(refreshYouTubeToken(config), {
      message: 'YouTube authorization expired or revoked. Reconnect the channel.',
    });
  });
});
