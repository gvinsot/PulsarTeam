import { z } from 'zod';

const graph = 'https://graph.instagram.com';
const permissions = ['instagram_business_basic', 'instagram_business_content_publish'];
const id = z.union([
  z.string().regex(/^\d+$/),
  z.number().int().positive().safe().transform(String),
]);
const tokenSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive(),
});
const idResponse = z.object({ id });
const statusResponse = z.object({
  status_code: z.enum(['IN_PROGRESS', 'FINISHED', 'PUBLISHED', 'ERROR', 'EXPIRED']),
});
const profile = z.object({ user_id: id, username: z.string().min(1) });
const grant = z.object({
  access_token: z.string().min(1),
  permissions: z.union([z.string(), z.array(z.string())]).optional(),
});

function parsed<T>(schema: z.ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) throw new Error('Instagram returned an invalid response');
  return result.data;
}

// Some Instagram endpoints wrap their response in a one-element data array.
function firstRecord(data: unknown): unknown {
  if (data && typeof data === 'object' && 'data' in data && Array.isArray(data.data)) {
    return data.data[0];
  }
  return data;
}

function graphUrl(path: string) {
  const version = process.env.INSTAGRAM_GRAPH_VERSION || 'v27.0';
  if (!/^v\d+\.\d+$/.test(version)) throw new Error('Invalid Instagram Graph API version');
  return new URL(`${graph}/${version}/${path}`);
}

function numericId(value: string) {
  if (!/^\d+$/.test(value)) throw new Error('Invalid Instagram ID');
  return value;
}

async function request(url: URL, options: RequestInit = {}): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...options,
      signal: AbortSignal.timeout(30_000),
      redirect: 'error',
    });
  } catch {
    // Token exchanges require a query string containing credentials.
    throw new Error('Instagram request failed before receiving a response');
  }
  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const result = z.object({ error: z.object({ code: z.number().int() }) }).safeParse(data);
    const code = result.success ? `, code ${result.data.error.code}` : '';
    throw new Error(`Instagram API returned HTTP ${response.status}${code}`);
  }
  return data;
}

function headers(token: string) {
  return { Authorization: `Bearer ${token}` };
}

async function postId(url: URL, accessToken: string, body: Record<string, string | boolean>) {
  const data = await request(url, {
    method: 'POST',
    headers: { ...headers(accessToken), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return parsed(idResponse, data).id;
}

export function instagramAuthorizationUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
}) {
  const url = new URL('https://www.instagram.com/oauth/authorize');
  url.search = new URLSearchParams({
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    response_type: 'code',
    scope: permissions.join(','),
    state: input.state,
  }).toString();
  return url.href;
}

async function getLongLivedToken(endpoint: string, query: Record<string, string>) {
  const url = new URL(endpoint, graph);
  url.search = new URLSearchParams(query).toString();
  const token = parsed(tokenSchema, await request(url));
  return { accessToken: token.access_token, expiresIn: token.expires_in };
}

export async function getInstagramAccount({ accessToken }: { accessToken: string }) {
  const url = graphUrl('me');
  url.searchParams.set('fields', 'user_id,username');
  const account = parsed(
    profile,
    firstRecord(await request(url, { headers: headers(accessToken) }))
  );
  return { accountId: account.user_id, username: account.username };
}

export async function verifyInstagramPublisher({ accessToken }: { accessToken: string }) {
  const account = await getInstagramAccount({ accessToken });
  // Reading the publishing quota requires both Instagram Login publishing scopes.
  const url = graphUrl(`${numericId(account.accountId)}/content_publishing_limit`);
  url.searchParams.set('fields', 'quota_usage');
  const data = await request(url, { headers: headers(accessToken) });
  parsed(z.object({ quota_usage: z.number().int().nonnegative() }), firstRecord(data));
  return account;
}

export async function exchangeInstagramCode(input: {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  code: string;
}) {
  const body = new FormData();
  body.set('client_id', input.clientId);
  body.set('client_secret', input.clientSecret);
  body.set('redirect_uri', input.redirectUri);
  body.set('code', input.code);
  body.set('grant_type', 'authorization_code');
  const data = await request(new URL('https://api.instagram.com/oauth/access_token'), {
    method: 'POST',
    body,
  });
  const short = parsed(grant, firstRecord(data));
  if (short.permissions !== undefined) {
    const granted = Array.isArray(short.permissions)
      ? short.permissions
      : short.permissions.split(/[\s,]+/);
    if (!permissions.every(scope => granted.includes(scope))) {
      throw new Error('Instagram publishing permission was not granted');
    }
  }
  const token = await getLongLivedToken('/access_token', {
    grant_type: 'ig_exchange_token',
    client_secret: input.clientSecret,
    access_token: short.access_token,
  });
  return { ...token, ...(await getInstagramAccount(token)) };
}

export function refreshInstagramToken({ accessToken }: { accessToken: string }) {
  return getLongLivedToken('/refresh_access_token', {
    grant_type: 'ig_refresh_token',
    access_token: accessToken,
  });
}

export async function createInstagramReel(input: {
  accessToken: string;
  accountId: string;
  videoUrl: string;
  caption: string;
}) {
  const video = URL.parse(input.videoUrl);
  if (!video || video.protocol !== 'https:' || video.username || video.password || video.hash) {
    throw new Error('Instagram requires an HTTPS video URL');
  }
  if (Array.from(input.caption).length > 2200)
    throw new Error('Instagram caption exceeds 2200 characters');
  return postId(graphUrl(`${numericId(input.accountId)}/media`), input.accessToken, {
    media_type: 'REELS',
    video_url: video.href,
    caption: input.caption,
    share_to_feed: true,
  });
}

export async function getInstagramReelStatus(input: { accessToken: string; containerId: string }) {
  const url = graphUrl(numericId(input.containerId));
  url.searchParams.set('fields', 'status_code');
  const data = await request(url, { headers: headers(input.accessToken) });
  return parsed(statusResponse, data).status_code;
}

export async function publishInstagramReel(input: {
  accessToken: string;
  accountId: string;
  containerId: string;
}) {
  return postId(graphUrl(`${numericId(input.accountId)}/media_publish`), input.accessToken, {
    creation_id: numericId(input.containerId),
  });
}
