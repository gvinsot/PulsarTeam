import type { SocialClip } from './catalog.js';
import { clipDescription, loadClipVideo } from './catalog.js';
import * as instagram from './instagram.js';
import * as youtube from './youtube.js';

export interface Delivery {
  clip: SocialClip;
  status: 'pending' | 'submitting';
  checkpoint: string | null;
}

export type SocialCredentials =
  | { accessToken: string; accountId: string }
  | { clientId: string; clientSecret: string; refreshToken: string };

export type DeliveryResult =
  { status: 'processing' } | { status: 'published' | 'review'; remoteId?: string };

export const transports = { ...instagram, ...youtube, loadClipVideo };

export async function deliver(
  job: Delivery,
  credentials: SocialCredentials & { accessToken?: string },
  save: (checkpoint: string, submitting: boolean) => Promise<void>,
  transport = transports
): Promise<DeliveryResult> {
  const caption = clipDescription(job.clip);
  if ('refreshToken' in credentials) {
    const accessToken =
      credentials.accessToken ?? (await transport.refreshYouTubeToken(credentials)).accessToken;
    if (job.checkpoint?.startsWith('video:')) {
      const id = job.checkpoint.slice(6);
      const status = await transport.getYouTubePublication({ accessToken, id });
      return status === 'processing' ? { status } : { status, remoteId: id };
    }
    try {
      const receipt = await transport.publishYouTube({
        accessToken,
        video: await transport.loadClipVideo(job.clip),
        title: job.clip.title,
        description: caption,
        categoryId: job.clip.youtubeCategoryId,
        sessionUrl: job.checkpoint,
        saveSession: session => save(session, true),
      });
      if (receipt.privacyStatus !== 'public') return { status: 'review', remoteId: receipt.id };
      await save('video:' + receipt.id, true);
      return { status: 'processing' };
    } catch (error) {
      if (error instanceof youtube.YouTubeSessionExpiredError) return { status: 'review' };
      throw error;
    }
  }
  let containerId = job.checkpoint;
  if (!containerId) {
    await transport.loadClipVideo(job.clip);
    containerId = await transport.createInstagramReel({
      ...credentials,
      videoUrl: job.clip.videoUrl,
      caption,
    });
    await save(containerId, false);
    return { status: 'processing' };
  }
  const state = await transport.getInstagramReelStatus({ ...credentials, containerId });
  if (state === 'PUBLISHED') return { status: 'published' };
  if (state === 'IN_PROGRESS') return { status: 'processing' };
  if (state !== 'FINISHED' || job.status === 'submitting') return { status: 'review' };
  // Commit the intent before the only non-idempotent call. A lost response is
  // reconciled from this container; a FINISHED container is never sent twice.
  await save(containerId, true);
  const remoteId = await transport.publishInstagramReel({ ...credentials, containerId });
  return { status: 'published', remoteId };
}
