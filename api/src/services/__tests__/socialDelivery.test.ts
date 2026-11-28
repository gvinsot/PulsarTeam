import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCatalog, type SocialClip } from '../social/catalog.js';
import { deliver, transports, type Delivery } from '../social/deliver.js';
import { nextClip } from '../social/worker.js';

const url = 'https://example.com/videos/catalog.json';
const clip: SocialClip = {
  id: 'first',
  title: 'First clip',
  description: 'Project video',
  videoUrl: 'https://example.com/videos/first.mp4',
  pageUrl: 'https://example.com/videos/first/',
  sha256: 'a'.repeat(64),
};
const ig = { accessToken: 'testing', accountId: '42' };
const job: Delivery = { clip, checkpoint: '123', status: 'pending' };
const unexpected = async (): Promise<never> => {
  throw new Error('Unexpected provider call');
};

test('catalog is ordered, same-origin and rejects duplicate IDs or invalid digests', () => {
  assert.deepEqual(parseCatalog({ clips: [clip] }, url), [clip]);
  for (const clips of [
    [clip, clip],
    [{ ...clip, sha256: 'bad' }],
    [{ ...clip, videoUrl: 'https://other.example/a' }],
  ]) {
    assert.throws(() => parseCatalog({ clips }, url));
  }
  assert.equal(nextClip([clip], [{ clip_id: 'renamed', sha256: clip.sha256 }]), undefined);
  assert.equal(nextClip([clip], [{ clip_id: clip.id, sha256: null }]), undefined);
  assert.equal(nextClip([clip], []), clip);
});

test('persist Instagram intent before publishing and reconcile after a lost receipt', async () => {
  let sent = 0;
  let saved = false;
  const provider = {
    ...transports,
    getInstagramReelStatus: async () => 'FINISHED' as const,
    publishInstagramReel: async () => {
      assert.ok(saved);
      sent++;
      throw new Error('lost receipt');
    },
  };
  await assert.rejects(
    deliver(
      job,
      ig,
      async (id, submitting) => {
        assert.equal(id, '123');
        saved = submitting;
      },
      provider
    ),
    /lost receipt/
  );
  const interrupted = { ...job, status: 'submitting' as const };
  assert.deepEqual(await deliver(interrupted, ig, unexpected, provider), { status: 'review' });
  assert.deepEqual(
    await deliver(interrupted, ig, unexpected, {
      ...provider,
      getInstagramReelStatus: async () => 'PUBLISHED',
    }),
    { status: 'published' }
  );
  assert.equal(sent, 1);
});

test('YouTube keeps non-public receipts and expired sessions for review', async () => {
  const auth = { clientId: 'c', clientSecret: 's', refreshToken: 'r' };
  const provider = {
    ...transports,
    refreshYouTubeToken: async () => ({ accessToken: 'a', expiresIn: 60 }),
    loadClipVideo: async () => new Blob(['test']),
    publishYouTube: async () => ({
      id: 'v',
      url: 'https://www.youtube.com/watch?v=v',
      privacyStatus: 'private' as const,
    }),
  };
  assert.deepEqual(await deliver(job, auth, unexpected, provider), {
    status: 'review',
    remoteId: 'v',
  });
  assert.deepEqual(
    await deliver(job, auth, unexpected, {
      ...provider,
      publishYouTube: async () => {
        throw new transports.YouTubeSessionExpiredError();
      },
    }),
    { status: 'review' }
  );
});
