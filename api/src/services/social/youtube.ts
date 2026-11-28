const UPLOAD_ENDPOINT = 'https://www.googleapis.com/upload/youtube/v3/videos';
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';

type YouTubePrivacy = 'public' | 'private' | 'unlisted';

export interface Publication {
  accessToken: string;
  video: Blob;
  title: string;
  description: string;
  categoryId?: string;
  sessionUrl?: string | null;
  saveSession: (url: string) => Promise<void>;
}

export interface Receipt {
  id: string;
  url: string;
  privacyStatus: YouTubePrivacy;
}

export class YouTubeSessionExpiredError extends Error {
  constructor() {
    super(
      'YouTube upload session expired. Check the channel for this clip before starting a new upload.'
    );
  }
}

async function request(url: string, init: RequestInit, timeoutMs: number) {
  // Never follow a redirect with a credential, or put a session URI in an error.
  try {
    return await fetch(url, {
      ...init,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new Error('YouTube request interrupted. Retry using the saved upload session.');
  }
}

function checkedSession(value: string | null): string {
  const url = value && URL.canParse(value) ? new URL(value) : null;
  if (
    !url ||
    url.origin !== 'https://www.googleapis.com' ||
    url.username ||
    url.password ||
    url.hash ||
    url.pathname !== '/upload/youtube/v3/videos' ||
    !url.searchParams.get('upload_id')
  ) {
    throw new Error('Invalid YouTube upload session.');
  }
  return url.href;
}

async function readReceipt(response: Response): Promise<Receipt> {
  const data = await response.json().catch(() => null);
  const privacyStatus = data?.status?.privacyStatus;
  if (
    typeof data?.id !== 'string' ||
    !/^[a-zA-Z0-9_-]+$/.test(data.id) ||
    !['public', 'private', 'unlisted'].includes(privacyStatus)
  ) {
    throw new Error(
      'YouTube returned an incomplete upload receipt. Retry using the saved session.'
    );
  }
  return { id: data.id, url: `https://www.youtube.com/watch?v=${data.id}`, privacyStatus };
}

export async function getYouTubePublication(input: {
  accessToken: string;
  id: string;
}): Promise<'processing' | 'published' | 'review'> {
  if (!/^[a-zA-Z0-9_-]+$/.test(input.id)) throw new Error('Invalid YouTube video ID.');
  const query = new URLSearchParams({
    id: input.id,
    part: 'status',
    fields: 'items(id,status(uploadStatus,privacyStatus))',
  });
  const response = await request(
    `https://www.googleapis.com/youtube/v3/videos?${query}`,
    {
      headers: { Authorization: `Bearer ${input.accessToken}` },
    },
    30_000
  );
  if (response.status === 404) return 'review';
  if (!response.ok) throw new Error(`YouTube publication lookup returned HTTP ${response.status}.`);
  const result = await response.json().catch(() => null);
  if (!Array.isArray(result?.items))
    throw new Error('YouTube publication lookup returned an invalid response.');
  const item = result.items[0];
  if (item?.id !== input.id || item.status?.privacyStatus !== 'public') return 'review';
  if (item.status.uploadStatus === 'processed') return 'published';
  return item.status.uploadStatus === 'uploaded' ? 'processing' : 'review';
}

async function nextOffset(response: Response, size: number) {
  if (response.status === 404 || response.status === 410) throw new YouTubeSessionExpiredError();
  if (response.status !== 308) throw new Error(`YouTube upload returned HTTP ${response.status}.`);
  // A server may ask us to wait even when a prefix was accepted. The scheduler
  // will probe the existing session on its next run, without repeating a POST.
  if (response.headers.has('retry-after')) {
    throw new Error('YouTube asked to defer the upload. Retry using the saved session.');
  }
  const range = response.headers.get('range');
  if (!range) return 0;
  const match = /^bytes=0-(\d+)$/i.exec(range);
  const offset = match ? Number(match[1]) + 1 : NaN;
  if (!Number.isSafeInteger(offset) || offset <= 0 || offset >= size) {
    throw new Error('Invalid YouTube upload offset. Retry using the saved session.');
  }
  return offset;
}

export async function publishYouTube(input: Publication): Promise<Receipt> {
  const { video, title, description } = input;
  if (
    !video.size ||
    !title.trim() ||
    [...title].length > 100 ||
    Buffer.byteLength(description) > 5000 ||
    /[<>]/.test(title + description)
  ) {
    throw new Error('Invalid YouTube video, title, or description.');
  }
  const headers = { Authorization: `Bearer ${input.accessToken}` };
  let session: string;
  let offset = 0;
  if (input.sessionUrl != null) {
    session = checkedSession(input.sessionUrl);
    const response = await request(
      session,
      {
        method: 'PUT',
        headers: { ...headers, 'Content-Length': '0', 'Content-Range': `bytes */${video.size}` },
      },
      30_000
    );
    if (response.ok) return readReceipt(response);
    offset = await nextOffset(response, video.size);
  } else {
    const response = await request(
      `${UPLOAD_ENDPOINT}?uploadType=resumable&part=snippet,status`,
      {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
          'X-Upload-Content-Type': 'video/mp4',
          'X-Upload-Content-Length': String(video.size),
        },
        body: JSON.stringify({
          snippet: { title, description, categoryId: input.categoryId ?? '22' },
          status: { privacyStatus: 'public' },
        }),
      },
      30_000
    );
    if (!response.ok)
      throw new Error(`YouTube upload initiation returned HTTP ${response.status}.`);
    session = checkedSession(response.headers.get('location'));
    // No bytes may leave until a restarted worker can recover this session.
    await input.saveSession(session);
  }

  const response = await request(
    session,
    {
      method: 'PUT',
      headers: {
        ...headers,
        'Content-Type': 'video/mp4',
        'Content-Length': String(video.size - offset),
        'Content-Range': `bytes ${offset}-${video.size - 1}/${video.size}`,
      },
      body: video.slice(offset),
    },
    180_000
  );
  if (response.ok) return readReceipt(response);
  await nextOffset(response, video.size);
  throw new Error('YouTube accepted part of the upload. Retry using the saved session.');
}

export async function refreshYouTubeToken(input: {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  verifyScopes?: boolean;
}): Promise<{ accessToken: string; expiresIn: number }> {
  const response = await request(
    TOKEN_ENDPOINT,
    {
      method: 'POST',
      body: new URLSearchParams({
        client_id: input.clientId,
        client_secret: input.clientSecret,
        refresh_token: input.refreshToken,
        grant_type: 'refresh_token',
      }),
    },
    30_000
  );
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    if (data?.error === 'invalid_grant')
      throw new Error('YouTube authorization expired or revoked. Reconnect the channel.');
    throw new Error(`YouTube OAuth refresh returned HTTP ${response.status}.`);
  }
  if (
    typeof data?.access_token !== 'string' ||
    !data.access_token ||
    !Number.isFinite(data.expires_in) ||
    data.expires_in <= 0
  ) {
    throw new Error('YouTube OAuth refresh returned an invalid token response.');
  }
  if (input.verifyScopes) {
    const granted = typeof data.scope === 'string' ? data.scope.split(' ') : [];
    const hasScope = (name: string) => granted.includes(`https://www.googleapis.com/auth/${name}`);
    if (!hasScope('youtube') && !(hasScope('youtube.upload') && hasScope('youtube.readonly'))) {
      throw new Error('Google must grant YouTube upload and channel read access.');
    }
  }
  return { accessToken: data.access_token, expiresIn: data.expires_in };
}

export async function getYouTubeAccount(accessToken: string) {
  const response = await request(
    'https://www.googleapis.com/youtube/v3/channels?mine=true&part=snippet&fields=items(id,snippet(title))',
    { headers: { Authorization: `Bearer ${accessToken}` } },
    30_000
  );
  if (!response.ok) throw new Error(`YouTube channel lookup returned HTTP ${response.status}.`);
  const data = await response.json().catch(() => null);
  const channel = Array.isArray(data?.items) && data.items.length === 1 ? data.items[0] : null;
  if (
    typeof channel?.id !== 'string' ||
    !/^UC[a-zA-Z0-9_-]+$/.test(channel.id) ||
    typeof channel?.snippet?.title !== 'string'
  ) {
    throw new Error('Select one YouTube channel when granting access.');
  }
  return { accountId: String(channel.id), name: String(channel.snippet.title) };
}
