import { createHash } from 'node:crypto';
import { z } from 'zod';
import { remoteMcpFetch, validateRemoteUrl } from '../remoteMcpFetch.js';
import { assertPublicUrl } from '../../lib/ssrfGuard.js';

const clipSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
  title: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[^<>]+$/),
  description: z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .regex(/^[^<>]+$/),
  videoUrl: z.url(),
  pageUrl: z.url(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  youtubeCategoryId: z
    .string()
    .regex(/^[0-9]{1,3}$/)
    .optional(),
});
export type SocialClip = z.infer<typeof clipSchema>;
export function socialEnvironment() {
  return process.env.APP_ENVIRONMENT?.trim().toLowerCase() || 'dev';
}
const catalog = z.object({ clips: z.array(clipSchema).max(5000) });

export function parseCatalog(json: unknown, catalogUrl: string, preview = false): SocialClip[] {
  const source = validateRemoteUrl(catalogUrl);
  const { clips } = catalog.parse(json);
  const ids = new Set<string>();
  for (const clip of clips) {
    for (const key of ['pageUrl', 'videoUrl'] as const) {
      const link = validateRemoteUrl(clip[key]);
      if (link.origin === source.origin) continue;
      // A QA mirror serves the production catalog verbatim. Verify its local
      // files while keeping the production origin restriction in live campaigns.
      if (preview && source.hostname === 'qa.' + link.hostname && source.port === link.port) {
        link.hostname = source.hostname;
        clip[key] = link.href;
      } else {
        throw new Error('Cross-origin clip');
      }
    }
    if (ids.has(clip.id)) throw new Error('Duplicate catalog ID');
    ids.add(clip.id);
    const caption = clipDescription(clip);
    if ([...caption].length > 2200 || Buffer.byteLength(caption) > 5000) {
      throw new Error('Caption exceeds provider limits');
    }
  }
  return clips;
}

export function clipDescription(clip: SocialClip) {
  return clip.description + '\n\n' + clip.pageUrl;
}

// Check both the advertised and the received size, including chunked bodies.
async function download(url: string, limit: number, fetcher: typeof fetch) {
  await assertPublicUrl(url);
  const response = await fetcher(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw new Error('Media or catalog unavailable or too large');
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new Error('Media or catalog too large');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

export async function loadCatalog(url: string, preview = false) {
  return parseCatalog(
    JSON.parse((await download(url, 2_000_000, remoteMcpFetch)).toString()),
    url,
    preview
  );
}

export const maxVideoBytes = 96 * 1024 * 1024;

export function verifyClipBytes(clip: SocialClip, bytes: Buffer) {
  if (!bytes.length || createHash('sha256').update(bytes).digest('hex') !== clip.sha256) {
    throw new Error('Video digest differs from the catalog');
  }
}

export async function loadClipVideo(clip: SocialClip) {
  const bytes = await download(clip.videoUrl, maxVideoBytes, remoteMcpFetch);
  verifyClipBytes(clip, bytes);
  return new Blob([new Uint8Array(bytes)], { type: 'video/mp4' });
}
