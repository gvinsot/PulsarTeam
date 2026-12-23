import { getPool } from './connection.js';
import { encryptFields, decryptFields } from '../../lib/crypto.js';

// The whole files blob is a secret (a runner's .env can carry provider API
// keys), so we store it as a single encrypted JSON string under `files`.
const SECRET_FIELDS = ['files'] as const;

export interface RunnerConfigFiles {
  [relativePath: string]: string;
}

/** Read the persisted config files for a runner+scope, or null if none. */
export async function getRunnerConfig(
  runner: string,
  scopeType: string,
  scopeId: string
): Promise<{ files: RunnerConfigFiles } | null> {
  const pool = getPool();
  if (!pool) return null;
  try {
    const result = await pool.query(
      'SELECT data FROM runner_configs WHERE runner = $1 AND scope_type = $2 AND scope_id = $3',
      [runner, scopeType, scopeId]
    );
    const data = result.rows[0]?.data;
    if (!data) return null;
    const dec = decryptFields(data, SECRET_FIELDS);
    let files: RunnerConfigFiles = {};
    try {
      files = typeof dec.files === 'string' ? JSON.parse(dec.files) : dec.files || {};
    } catch {
      files = {};
    }
    return { files };
  } catch (err: any) {
    console.error('Failed to get runner config:', err.message);
    return null;
  }
}

/** Upsert the config files for a runner+scope. */
export async function saveRunnerConfig(
  runner: string,
  scopeType: string,
  scopeId: string,
  files: RunnerConfigFiles
): Promise<void> {
  const pool = getPool();
  if (!pool) return;
  try {
    const blob = encryptFields({ files: JSON.stringify(files || {}) }, SECRET_FIELDS);
    await pool.query(
      `INSERT INTO runner_configs (runner, scope_type, scope_id, data, updated_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (runner, scope_type, scope_id) DO UPDATE SET data = $4, updated_at = NOW()`,
      [runner, scopeType, scopeId, JSON.stringify(blob)]
    );
  } catch (err: any) {
    console.error('Failed to save runner config:', err.message);
  }
}

export async function deleteRunnerConfig(
  runner: string,
  scopeType: string,
  scopeId: string
): Promise<void> {
  const pool = getPool();
  if (!pool) return;
  try {
    await pool.query(
      'DELETE FROM runner_configs WHERE runner = $1 AND scope_type = $2 AND scope_id = $3',
      [runner, scopeType, scopeId]
    );
  } catch (err: any) {
    console.error('Failed to delete runner config:', err.message);
  }
}

// Bind both reads and writes to the current relational owner. A terminal can
// outlive an ownership change, so the owner supplied by the runner alone isn't
// enough. A missing row is different from a logout (a versioned empty map).
export async function readRunnerAuth(runner: string, agentId: string, ownerId: string) {
  const pool = getPool();
  if (!pool) throw new Error('database unavailable');
  const result = await pool.query(
    `SELECT c.data FROM agents a
     LEFT JOIN runner_configs c ON c.runner = $1 AND c.scope_type = 'user'
       AND c.scope_id = a.owner_id::text
     WHERE a.id = $2 AND a.owner_id = $3`,
    [runner, agentId, ownerId]
  );
  if (!result.rows.length) return null;
  const data = result.rows[0].data;
  if (!data) return { version: null, files: {} };
  const decoded = decryptFields(data, SECRET_FIELDS);
  return { version: data.version, files: JSON.parse(decoded.files) };
}

// Multiple agents can refresh tokens concurrently. Only the session that
// observed the current version may replace it, including on first login.
export async function writeRunnerAuth(
  runner: string,
  agentId: string,
  ownerId: string,
  version: string | null,
  files: RunnerConfigFiles
) {
  const pool = getPool();
  if (!pool) throw new Error('database unavailable');
  const blob = encryptFields({ files: JSON.stringify(files) }, SECRET_FIELDS);
  const result = await pool.query(
    `INSERT INTO runner_configs (runner, scope_type, scope_id, data)
     SELECT $1, 'user', owner_id::text, $4::jsonb || jsonb_build_object('version', gen_random_uuid())
     FROM agents WHERE id = $2 AND owner_id = $3
     ON CONFLICT (runner, scope_type, scope_id) DO UPDATE
       SET data = EXCLUDED.data, updated_at = NOW()
       WHERE runner_configs.data->>'version' = $5
     RETURNING data->>'version' AS version`,
    [runner, agentId, ownerId, JSON.stringify(blob), version]
  );
  return result.rows[0]?.version ?? null;
}
