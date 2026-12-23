import type { PoolClient } from 'pg';
import { encryptString } from '../../lib/crypto.js';
import type { SocialProvider, SocialSettings } from '../../schemas/social.js';
import { insertProjectBoard } from '../database/projectBoards.js';
import { getPool } from '../database/connection.js';
import { socialEnvironment } from './catalog.js';
import { verifyInstagramPublisher } from './instagram.js';
import { getYouTubeAccount, refreshYouTubeToken } from './youtube.js';

export class SettingsError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

interface Connection {
  accountId: string;
  label: string;
  credential: string;
}

async function connect(
  provider: SocialProvider,
  input: NonNullable<SocialSettings['credentials']>
): Promise<Connection> {
  if (provider === 'instagram' && 'accessToken' in input) {
    const account = await verifyInstagramPublisher(input);
    return {
      accountId: account.accountId,
      label: `@${account.username} (${account.accountId})`,
      credential: encryptString(
        JSON.stringify({ accessToken: input.accessToken, accountId: account.accountId })
      ),
    };
  }
  if (provider === 'youtube' && 'refreshToken' in input) {
    const { accessToken } = await refreshYouTubeToken({ ...input, verifyScopes: true });
    const account = await getYouTubeAccount(accessToken);
    return {
      accountId: account.accountId,
      label: `${account.name} (${account.accountId})`,
      credential: encryptString(JSON.stringify(input)),
    };
  }
  throw new SettingsError(400, 'Credentials do not match the publishing platform.');
}

interface Channel {
  id: string;
  connected: boolean;
  account_label: string;
}

async function mutateChannel(
  environment: string,
  projectId: string,
  provider: SocialProvider,
  work: (client: PoolClient, channel: Channel) => Promise<void>,
  create?: SocialSettings
) {
  const pool = getPool();
  if (!pool) throw new SettingsError(503, 'Database unavailable');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const scope = [environment, projectId, provider];
    if (create) {
      await insertProjectBoard(client, projectId, 'video_campaign');
      await client.query(
        `INSERT INTO social_channels(environment, project_id, provider, catalog_url, interval_hours)
         VALUES ($1,$2,$3,$4,$5) ON CONFLICT (environment,project_id,provider) DO NOTHING`,
        [...scope, create.catalogUrl, create.intervalHours]
      );
    }
    // Use the same channel key as the publishing worker. A concurrent update
    // must see the record after obtaining the lock, including a refreshed token.
    const { rows: found } = await client.query<{ id: string; locked: boolean }>(
      `SELECT id, pg_try_advisory_xact_lock(hashtextextended(id::text,0)) AS locked
       FROM social_channels WHERE environment=$1 AND project_id=$2 AND provider=$3`,
      scope
    );
    if (!found[0]) throw new SettingsError(404, 'Channel settings not found.');
    if (!found[0].locked)
      throw new SettingsError(409, 'The publisher is using this channel. Retry shortly.');
    const { rows } = await client.query<Channel>(
      'SELECT id, credential IS NOT NULL AS connected, account_label FROM social_channels WHERE id=$1',
      [found[0].id]
    );
    if (!rows[0]) throw new SettingsError(404, 'Channel settings not found.');
    await work(client, rows[0]);
    await client.query('COMMIT');
    return { success: true };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function readSocialCampaign(projectId: string) {
  const environment = socialEnvironment();
  const pool = getPool();
  if (!pool) throw new SettingsError(503, 'Database unavailable');
  const { rows } = await pool.query(
    `SELECT c.provider, c.catalog_url AS "catalogUrl", c.interval_hours AS "intervalHours",
              c.enabled, c.credential IS NOT NULL AS connected, c.last_status AS "lastStatus",
              c.next_run_at AS "nextRunAt", c.account_label AS "accountLabel",
              COALESCE((SELECT json_agg(json_build_object('clipId',d.clip_id,'status',d.status,'remoteId',d.remote_id)
                ORDER BY d.updated_at DESC, d.clip_id) FROM social_deliveries d WHERE d.channel_id=c.id), '[]') AS deliveries
       FROM social_channels c WHERE c.environment=$1 AND c.project_id=$2 ORDER BY c.provider`,
    [environment, projectId]
  );
  return { channels: rows, previewOnly: environment !== 'prod' };
}

export async function configureSocialPreview(
  projectId: string,
  provider: SocialProvider,
  input: Pick<SocialSettings, 'catalogUrl' | 'intervalHours' | 'alreadyPublished'>
) {
  const environment = socialEnvironment();
  if (environment !== 'dev' && environment !== 'qa')
    throw new SettingsError(
      403,
      'Social previews can only be configured on a QA or development instance.'
    );
  return saveSettings(environment, projectId, provider, {
    catalogUrl: input.catalogUrl,
    intervalHours: input.intervalHours,
    alreadyPublished: input.alreadyPublished,
    enabled: true,
  });
}

export async function configureSocialChannel(
  projectId: string,
  provider: SocialProvider,
  input: SocialSettings
) {
  const environment = socialEnvironment();
  let connection: Connection | undefined;
  if (input.credentials) {
    if (environment !== 'prod')
      throw new SettingsError(
        400,
        'Account credentials are only accepted on the publishing instance.'
      );
    try {
      connection = await connect(provider, input.credentials);
    } catch (error) {
      if (error instanceof SettingsError) throw error;
      throw new SettingsError(
        422,
        'Could not validate the account and publishing permissions. Check the credentials and try again.'
      );
    }
  }
  return saveSettings(environment, projectId, provider, input, connection);
}

function saveSettings(
  environment: string,
  projectId: string,
  provider: SocialProvider,
  input: SocialSettings,
  connection?: Connection
) {
  const previewOnly = environment !== 'prod';
  return mutateChannel(
    environment,
    projectId,
    provider,
    async (client, channel) => {
      if (input.enabled && !previewOnly && !channel.connected && !connection)
        throw new SettingsError(
          400,
          'Connect the publishing account before enabling this channel.'
        );
      if (
        connection &&
        channel.account_label &&
        !channel.account_label.endsWith(` (${connection.accountId})`)
      ) {
        throw new SettingsError(
          409,
          'Reconnect the same publishing account to preserve its delivery history.'
        );
      }
      await client.query(
        `UPDATE social_channels SET catalog_url=$2, interval_hours=$3, enabled=$4,
           credential=COALESCE($5,credential), account_label=COALESCE($6,account_label),
           refresh_at=CASE WHEN $5::text IS NULL THEN refresh_at WHEN provider='instagram'
             THEN now()+interval '24 hours' ELSE now()+interval '30 days' END,
           next_run_at=CASE WHEN $4 AND NOT enabled THEN now() ELSE next_run_at END,
           failures=CASE WHEN $5::text IS NOT NULL THEN 0 ELSE failures END,
           last_status=CASE WHEN NOT $4 THEN 'paused' WHEN $5::text IS NOT NULL OR NOT enabled THEN 'ready' ELSE last_status END
         WHERE id=$1`,
        [
          channel.id,
          input.catalogUrl,
          input.intervalHours,
          input.enabled,
          connection?.credential ?? null,
          connection?.label ?? null,
        ]
      );
      if (input.alreadyPublished?.length) {
        await client.query(
          `INSERT INTO social_deliveries(channel_id,clip_id,status)
           SELECT $1,clip_id,'skipped' FROM (SELECT DISTINCT unnest($2::text[]) AS clip_id) clips
           ON CONFLICT (channel_id,clip_id) DO UPDATE SET status='skipped',checkpoint=NULL,updated_at=now()
           WHERE social_deliveries.status='pending'`,
          [channel.id, input.alreadyPublished]
        );
      }
    },
    input
  );
}

export function disconnectSocialChannel(projectId: string, provider: SocialProvider) {
  return mutateChannel(socialEnvironment(), projectId, provider, async (client, channel) => {
    await client.query(
      `UPDATE social_channels SET enabled=false,credential=NULL,refresh_at=NULL,
        last_status='disconnected',failures=0 WHERE id=$1`,
      [channel.id]
    );
  });
}

export function resolveSocialDelivery(
  projectId: string,
  provider: SocialProvider,
  clipId: string,
  decision: 'published' | 'retry'
) {
  return mutateChannel(socialEnvironment(), projectId, provider, async (client, channel) => {
    const { rowCount } = await client.query(
      `UPDATE social_deliveries SET status=$3,checkpoint=NULL,
          remote_id=CASE WHEN $3='pending' THEN NULL ELSE remote_id END, updated_at=now()
         WHERE channel_id=$1 AND clip_id=$2 AND status='review'`,
      [channel.id, clipId, decision === 'published' ? 'published' : 'pending']
    );
    if (!rowCount) throw new SettingsError(409, 'The clip has no pending review.');
    await client.query(
      `UPDATE social_channels SET failures=0,last_status='ready',next_run_at=CASE WHEN $2='retry'
          THEN now() ELSE now()+interval_hours*interval '1 hour' END WHERE id=$1`,
      [channel.id, decision]
    );
  });
}
