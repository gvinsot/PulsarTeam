import type { Pool, PoolClient } from 'pg';
import { getPool } from '../database/connection.js';
import { decryptString, encryptString } from '../../lib/crypto.js';
import { loadCatalog, loadClipVideo, socialEnvironment, type SocialClip } from './catalog.js';
import { deliver, type SocialCredentials, type Delivery } from './deliver.js';
import { refreshInstagramToken } from './instagram.js';
import { refreshYouTubeToken } from './youtube.js';

interface Channel {
  id: string;
  environment: string;
  catalog_url: string;
  enabled: boolean;
  credential: string | null;
  interval_hours: number;
  failures: number;
  refresh_due: boolean;
  publish_due: boolean;
}

const refreshDue = `(environment = 'prod' AND credential IS NOT NULL AND
  (refresh_at <= now() OR (provider = 'youtube' AND refresh_at IS NULL)))`;
const due = `environment = $1 AND project_id IS NOT NULL AND (
  (enabled AND next_run_at <= now()) OR
  ${refreshDue}
)`;

interface StoredDelivery extends Delivery {
  clip_id: string;
}

export function nextClip(
  clips: SocialClip[],
  history: { clip_id: string; sha256: string | null }[]
) {
  const ids = new Set(history.map(row => row.clip_id));
  const digests = new Set(history.map(row => row.sha256));
  return clips.find(clip => !ids.has(clip.id) && !digests.has(clip.sha256));
}

async function schedule(db: PoolClient, channel: Channel, status: string, seconds: number) {
  await db.query(
    `UPDATE social_channels SET last_status=$2, next_run_at=now()+$3*interval '1 second',
       failures=0 WHERE id=$1`,
    [channel.id, status, seconds]
  );
}

async function selectClip(db: PoolClient, channel: Channel) {
  const clips = await loadCatalog(channel.catalog_url, channel.environment !== 'prod');
  const { rows } = await db.query<{ clip_id: string; sha256: string | null }>(
    'SELECT clip_id, sha256 FROM social_deliveries WHERE channel_id=$1 AND (clip_id=ANY($2::text[]) OR sha256=ANY($3::text[]))',
    [channel.id, clips.map(c => c.id), clips.map(c => c.sha256)]
  );
  return nextClip(clips, rows);
}

async function publish(
  db: PoolClient,
  channel: Channel,
  credentials: (SocialCredentials & { accessToken?: string }) | null
) {
  const unresolved = await db.query<StoredDelivery & { needs_review: boolean }>(
    `SELECT clip_id,status,clip,checkpoint,(status='review') AS needs_review
     FROM social_deliveries WHERE channel_id=$1 AND status IN ('pending','submitting','review')
     ORDER BY updated_at LIMIT 1`,
    [channel.id]
  );
  let job = unresolved.rows[0];
  if (job?.needs_review) return schedule(db, channel, 'review', 86400);
  if (!job) {
    const clip = await selectClip(db, channel);
    if (!clip) return schedule(db, channel, 'empty', 3600);
    if (channel.environment !== 'prod') {
      await loadClipVideo(clip);
      return schedule(db, channel, 'preview', Math.min(channel.interval_hours, 24) * 3600);
    }
    const inserted = await db.query<StoredDelivery & { needs_review: boolean }>(
      `INSERT INTO social_deliveries(channel_id,clip_id,sha256,clip,status)
       VALUES($1,$2,$3,$4,'pending') RETURNING clip_id,status,clip,checkpoint,false AS needs_review`,
      [channel.id, clip.id, clip.sha256, JSON.stringify(clip)]
    );
    job = inserted.rows[0];
  }
  if (channel.environment !== 'prod') return schedule(db, channel, 'preview', 3600);
  if (!credentials) return schedule(db, channel, 'credentials', 3600);
  const result = await deliver(
    { ...job, checkpoint: job.checkpoint ? decryptString(job.checkpoint) : null },
    credentials,
    async (checkpoint, submitting) => {
      await db.query(
        `UPDATE social_deliveries SET checkpoint=$3, status=$4, updated_at=now()
         WHERE channel_id=$1 AND clip_id=$2`,
        [channel.id, job.clip_id, encryptString(checkpoint), submitting ? 'submitting' : 'pending']
      );
    }
  );
  if (result.status === 'processing') return schedule(db, channel, 'processing', 60);
  // The receipt and the cadence advance together, even if this replica dies.
  await db.query(
    `WITH receipt AS (
       UPDATE social_deliveries SET status=$3,remote_id=$4,checkpoint=NULL,updated_at=now()
       WHERE channel_id=$1 AND clip_id=$2 RETURNING channel_id
     ) UPDATE social_channels SET failures=0,last_status=$3,
       next_run_at=now()+interval_hours*interval '1 hour' WHERE id IN (SELECT channel_id FROM receipt)`,
    [channel.id, job.clip_id, result.status, result.remoteId ?? null]
  );
}

async function runChannel(db: PoolClient, channel: Channel) {
  let credentials: (SocialCredentials & { accessToken?: string }) | null = channel.credential
    ? JSON.parse(decryptString(channel.credential))
    : null;
  if (channel.refresh_due && credentials) {
    let refreshedCredential: string | null = null;
    let nextCheckSeconds = 30 * 86400;
    if ('accountId' in credentials) {
      const token = await refreshInstagramToken(credentials);
      credentials = { ...credentials, accessToken: token.accessToken };
      refreshedCredential = encryptString(JSON.stringify(credentials));
      nextCheckSeconds = Math.max(86400, Math.floor(token.expiresIn / 2));
    } else {
      // Google expires unused refresh tokens. A monthly exchange also supplies
      // the access token for any upload due in this tick; it stays in memory.
      const { accessToken } = await refreshYouTubeToken(credentials);
      credentials = { ...credentials, accessToken };
    }
    await db.query(
      `UPDATE social_channels SET credential=COALESCE($2,credential), refresh_at=now()+$3*interval '1 second',
         failures=CASE WHEN NOT enabled THEN 0 ELSE failures END,
         last_status=CASE WHEN NOT enabled THEN 'paused' ELSE last_status END
       WHERE id=$1`,
      [channel.id, refreshedCredential, nextCheckSeconds]
    );
  }
  if (channel.enabled && channel.publish_due) await publish(db, channel, credentials);
}

async function runIfDue(pool: Pool, id: string, environment: string) {
  const db = await pool.connect();
  try {
    const lock = await db.query<{ ok: boolean }>(
      'SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS ok',
      [id]
    );
    if (!lock.rows[0].ok) return;
    const current = await db.query<Channel>(
      `SELECT *, ${refreshDue} AS refresh_due,next_run_at<=now() AS publish_due
       FROM social_channels WHERE ${due} AND id=$2`,
      [environment, id]
    );
    const channel = current.rows[0];
    if (!channel) return;
    try {
      await runChannel(db, channel);
    } catch (error) {
      // Persist only a bounded status, never provider bodies or upload URLs.
      const auth = error instanceof Error && /revoked|code 190\b|HTTP 401\b/.test(error.message);
      const seconds = auth ? 21600 : Math.min(21600, 60 * 2 ** Math.min(channel.failures, 9));
      await db.query(
        `UPDATE social_channels SET failures=failures+1,last_status=$2,
          next_run_at=CASE WHEN enabled AND next_run_at<=now() THEN now()+$3*interval '1 second' ELSE next_run_at END,
          refresh_at=CASE WHEN ${refreshDue} THEN now()+$3*interval '1 second' ELSE refresh_at END
         WHERE id=$1`,
        [id, auth ? 'credentials' : 'retry', seconds]
      );
    }
  } finally {
    // Release only after the last durable write. Drop a broken connection.
    let broken = false;
    try {
      await db.query('SELECT pg_advisory_unlock_all()');
    } catch {
      broken = true;
    }
    db.release(broken);
  }
}

export async function runSocialTick(pool: Pool, environment = socialEnvironment()) {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM social_channels WHERE ${due} ORDER BY LEAST(next_run_at,refresh_at) LIMIT 24`,
    [environment]
  );
  for (const { id } of rows) await runIfDue(pool, id, environment);
}

export function startSocialWorker() {
  let running = false;
  const timer = setInterval(async () => {
    const pool = getPool();
    if (running || !pool) return;
    running = true;
    try {
      await runSocialTick(pool);
    } catch {
      console.error('[Social] Database unavailable during campaign tick');
    } finally {
      running = false;
    }
  }, 30_000);
  timer.unref();
  return () => clearInterval(timer);
}
