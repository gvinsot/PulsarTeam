import { createHash } from 'crypto';
import { removeLegacyDefaultBoards } from './boards.js';
import type { Queryable } from './baseSchema.js';
import { splitLegacyComments } from '../../lib/taskComments.js';

export type Migration = {
  id: string;
  name: string;
  fingerprint: string;
  transaction?: boolean;
  up: (db: Queryable) => Promise<void>;
};

const MIGRATION_LOCK_KEY = 'pulsarteam:schema_migrations';

async function runStatements(db: Queryable, statements: string[]) {
  for (const statement of statements) {
    await db.query(statement);
  }
}

function sqlMigration(id: string, name: string, statements: string[]): Migration {
  return {
    id,
    name,
    fingerprint: statements.join('\n'),
    up: db => runStatements(db, statements),
  };
}

function checksum(migration: Migration): string {
  return createHash('sha256').update(migration.fingerprint).digest('hex');
}

async function ensureMigrationTable(db: Queryable) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      checksum TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

const MIGRATIONS: Migration[] = [
  sqlMigration('202601010001_users_oauth_columns', 'users OAuth columns and nullable password', [
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS google_id TEXT UNIQUE',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS microsoft_id TEXT UNIQUE',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS github_id TEXT UNIQUE',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_url TEXT',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS last_seen TIMESTAMPTZ',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS terms_accepted_at TIMESTAMPTZ',
    'ALTER TABLE users ADD COLUMN IF NOT EXISTS tutorial_completed_at TIMESTAMPTZ',
    'ALTER TABLE users ALTER COLUMN password DROP NOT NULL',
  ]),

  sqlMigration('202601010002_boards_scope_columns', 'boards ownership and integration columns', [
    'ALTER TABLE boards ALTER COLUMN user_id DROP NOT NULL',
    'ALTER TABLE boards ADD COLUMN IF NOT EXISTS is_default BOOLEAN NOT NULL DEFAULT FALSE',
    "ALTER TABLE boards ADD COLUMN IF NOT EXISTS plugins JSONB NOT NULL DEFAULT '[]'",
    "ALTER TABLE boards ADD COLUMN IF NOT EXISTS mcp_auth JSONB NOT NULL DEFAULT '{}'",
    'ALTER TABLE boards ADD COLUMN IF NOT EXISTS project_id UUID REFERENCES projects(id) ON DELETE SET NULL',
    "ALTER TABLE boards ALTER COLUMN name SET DEFAULT 'My board'",
  ]),

  sqlMigration('202601010003_agents_owner_board_columns', 'agents owner and board columns', [
    'ALTER TABLE agents ADD COLUMN IF NOT EXISTS owner_id UUID REFERENCES users(id) ON DELETE SET NULL',
    'ALTER TABLE agents ADD COLUMN IF NOT EXISTS board_id UUID REFERENCES boards(id) ON DELETE SET NULL',
  ]),

  sqlMigration('202601010004_skills_text_ids', 'skills ids are text', [
    'ALTER TABLE skills ALTER COLUMN id TYPE TEXT',
  ]),

  sqlMigration('202601010005_token_usage_columns', 'token usage summary columns', [
    'ALTER TABLE token_usage_log ADD COLUMN IF NOT EXISTS context_tokens INTEGER DEFAULT 0',
    'ALTER TABLE token_usage_log ADD COLUMN IF NOT EXISTS idempotency_key TEXT',
    'ALTER TABLE token_usage_log ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES users(id) ON DELETE SET NULL',
  ]),

  sqlMigration('202601010006_tasks_runtime_columns', 'task runtime and targeting columns', [
    'ALTER TABLE tasks ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ',
    'ALTER TABLE tasks ADD COLUMN IF NOT EXISTS deleted_by UUID',
    'ALTER TABLE tasks ADD COLUMN IF NOT EXISTS execution_status TEXT',
    'ALTER TABLE tasks ADD COLUMN IF NOT EXISTS completed_action_idx INTEGER',
    'ALTER TABLE tasks ADD COLUMN IF NOT EXISTS action_running BOOLEAN DEFAULT FALSE',
    'ALTER TABLE tasks ADD COLUMN IF NOT EXISTS action_running_agent_id UUID',
    'ALTER TABLE tasks ADD COLUMN IF NOT EXISTS error_from_status TEXT',
    'ALTER TABLE tasks ADD COLUMN IF NOT EXISTS action_running_mode TEXT',
    'ALTER TABLE tasks ADD COLUMN IF NOT EXISTS assignee UUID',
    'ALTER TABLE tasks ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ',
    'ALTER TABLE tasks ADD COLUMN IF NOT EXISTS pending_on_enter TEXT',
    'ALTER TABLE tasks ADD COLUMN IF NOT EXISTS is_manual BOOLEAN DEFAULT FALSE',
    'ALTER TABLE tasks ADD COLUMN IF NOT EXISTS position BIGINT NOT NULL DEFAULT 0',
    'ALTER TABLE tasks ADD COLUMN IF NOT EXISTS environment TEXT',
    "UPDATE tasks SET environment = 'prod' WHERE environment IS NULL",
    "ALTER TABLE tasks ALTER COLUMN environment SET DEFAULT 'prod'",
    'ALTER TABLE tasks ALTER COLUMN environment SET NOT NULL',
    'ALTER TABLE tasks ALTER COLUMN agent_id DROP NOT NULL',
    'ALTER TABLE tasks DROP COLUMN IF EXISTS project',
    'ALTER TABLE tasks DROP COLUMN IF EXISTS repo_id',
    'ALTER TABLE tasks ADD COLUMN IF NOT EXISTS repo_provider TEXT',
    'ALTER TABLE tasks ADD COLUMN IF NOT EXISTS repo_full_name TEXT',
    "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS secondary_repos JSONB DEFAULT '[]'",
    'ALTER TABLE tasks ADD COLUMN IF NOT EXISTS storage_provider TEXT',
    'ALTER TABLE tasks ADD COLUMN IF NOT EXISTS storage_path TEXT',
  ]),

  sqlMigration('202601010007_board_audit_no_fk', 'board audit logs survive board deletion', [
    'ALTER TABLE board_audit_logs ALTER COLUMN board_id DROP NOT NULL',
    'ALTER TABLE board_audit_logs DROP CONSTRAINT IF EXISTS board_audit_logs_board_id_fkey',
  ]),

  // API keys stop being one ownerless instance-wide secret and become one row
  // per (user, scope). Existing rows keep `user_id`/`scope` NULL and are the
  // "legacy" keys: still accepted on /api/swarm/* so no integration breaks,
  // refused everywhere added since (middleware/apiKeyAuth.ts).
  //
  // CREATE TABLE first because `api_keys` is created by ensureApiKeysTable()
  // at the END of boot (src/index.ts), i.e. AFTER migrations run — on a fresh
  // database the ALTERs below would otherwise have nothing to alter.
  sqlMigration('202609010001_api_keys_user_scope', 'API keys are per user and per scope', [
    `CREATE TABLE IF NOT EXISTS api_keys (
       id TEXT PRIMARY KEY,
       key_hash TEXT NOT NULL,
       prefix TEXT NOT NULL,
       created_at TIMESTAMPTZ DEFAULT NOW(),
       hash_version INTEGER NOT NULL
     )`,
    // ON DELETE CASCADE, not SET NULL: a deleted user's key must stop working,
    // not silently demote itself into an instance-wide legacy key.
    'ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES users(id) ON DELETE CASCADE',
    'ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS scope TEXT',
    'ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS name TEXT',
    'ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS last_used_at TIMESTAMPTZ',
    // One key per (user, scope) — minting again replaces, which is how a user
    // rotates. Partial so the legacy rows (user_id NULL) are not constrained.
    `CREATE UNIQUE INDEX IF NOT EXISTS uniq_api_keys_user_scope
       ON api_keys (user_id, scope) WHERE user_id IS NOT NULL`,
    'CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys (user_id)',
  ]),

  // Recurring tasks stop being one row reset in place — which grew its history,
  // its commits and its audit trail without bound and hijacked a run still in
  // flight — and become a rule (is_template) that spawns one occurrence per due
  // date. The existing recurring rows ARE the rules: flipping them keeps the
  // user's configuration, and their accumulated history stays on the rule as the
  // archive of everything that ran before the split. The runtime state is wiped
  // in the same statement because a template must never look startable to the
  // workflow engine (a rule whose originalStatus is a mid-workflow column would
  // otherwise count as an active task for its agent).
  sqlMigration('202609120001_recurring_task_templates', 'recurring rules become templates', [
    'ALTER TABLE tasks ADD COLUMN IF NOT EXISTS is_template BOOLEAN NOT NULL DEFAULT FALSE',
    'ALTER TABLE tasks ADD COLUMN IF NOT EXISTS template_id UUID',
    'ALTER TABLE tasks ADD COLUMN IF NOT EXISTS occurrence_seq INTEGER',
    // A recurring task that was NOT finished had a live card on the board. The
    // flip below turns that card into the rule, so without this the board would
    // lose it for up to a full period. Backdating the reference timestamp by one
    // interval makes the scheduler's first tick spawn a replacement run within a
    // minute. A rule whose card was already `done` is left on its real schedule —
    // it had nothing visible to replace.
    `UPDATE tasks
        SET recurrence = jsonb_set(
              recurrence,
              '{lastResetAt}',
              to_jsonb(to_char(
                (NOW() - (
                  CASE WHEN recurrence->>'intervalMinutes' ~ '^[0-9]{1,7}$'
                       THEN (recurrence->>'intervalMinutes')::int ELSE 1440 END
                  || ' minutes')::interval)
                  AT TIME ZONE 'UTC',
                'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
              ))
            )
      WHERE recurrence IS NOT NULL
        AND deleted_at IS NULL
        AND status <> 'done'
        AND (recurrence->>'enabled') IS DISTINCT FROM 'false'`,
    `UPDATE tasks
        SET is_template = TRUE,
            status = COALESCE(NULLIF(recurrence->>'originalStatus', ''), 'backlog'),
            assignee = NULL,
            started_at = NULL,
            completed_at = NULL,
            execution_status = NULL,
            completed_action_idx = NULL,
            action_running = FALSE,
            action_running_agent_id = NULL,
            action_running_mode = NULL,
            pending_on_enter = NULL,
            error = NULL,
            error_from_status = NULL
      WHERE recurrence IS NOT NULL
        AND deleted_at IS NULL
        AND (recurrence->>'enabled') IS DISTINCT FROM 'false'`,
    // recurrence IS NOT NULL ⇔ is_template from here on: a disabled leftover on
    // a normal task would otherwise make the scheduler read a rule off a card.
    'UPDATE tasks SET recurrence = NULL WHERE recurrence IS NOT NULL AND is_template = FALSE',
    'CREATE INDEX IF NOT EXISTS idx_tasks_templates ON tasks(board_id) WHERE is_template AND deleted_at IS NULL',
    'CREATE INDEX IF NOT EXISTS idx_tasks_occurrences ON tasks(template_id, created_at) WHERE template_id IS NOT NULL',
  ]),

  // A third key kind: `insert`, bound to ONE board, able to create tasks there
  // and nothing else (services/apiKeyManager.ts). Unlike the ladder scopes a
  // user may hold several — one per integration feeding a board — so the
  // one-row-per-(user, scope) index is narrowed to the ladder scopes.
  //
  // ON DELETE CASCADE on the board for the same reason as on the user: a key
  // whose board is gone must stop existing, not survive board-less (a row
  // without its board is refused everywhere, but it has no reason to linger).
  sqlMigration('202609150001_api_keys_insert_scope', 'board-bound insert API keys', [
    'ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS board_id UUID REFERENCES boards(id) ON DELETE CASCADE',
    'DROP INDEX IF EXISTS uniq_api_keys_user_scope',
    `CREATE UNIQUE INDEX IF NOT EXISTS uniq_api_keys_user_scope
       ON api_keys (user_id, scope) WHERE user_id IS NOT NULL AND scope IN ('admin', 'management')`,
    'CREATE INDEX IF NOT EXISTS idx_api_keys_board ON api_keys (board_id) WHERE board_id IS NOT NULL',
  ]),

  // Text written outside the tenant (insert keys: webhooks, the public contact
  // form) is kept inert until a human approves it, and insert keys can be
  // narrowed to some columns of their board (lib/taskTrust.ts). Existing rows
  // stay NULL = written inside the tenant: nothing before this migration could
  // be flagged, and backfilling from `source` would strand live tasks.
  sqlMigration('202609160001_external_task_trust', 'external task trust and key columns', [
    'ALTER TABLE tasks ADD COLUMN IF NOT EXISTS trust_level TEXT',
    "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS security_flags JSONB DEFAULT '[]'",
    'ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS allowed_columns JSONB',
  ]),

  {
    id: '202607010001_remove_legacy_default_boards',
    name: 'remove legacy Default boards',
    fingerprint:
      'DROP INDEX uniq_boards_default; remove boards where is_default=true or name=Default; detach dependent rows',
    up: async db => {
      await db.query('DROP INDEX IF EXISTS uniq_boards_default');
      await removeLegacyDefaultBoards(db);
    },
  },
  sqlMigration('202609150001_task_human_views', 'track human views of MCP and API tasks', [
    'ALTER TABLE tasks ADD COLUMN IF NOT EXISTS human_viewed_at TIMESTAMPTZ',
    `CREATE INDEX IF NOT EXISTS idx_tasks_unseen_board ON tasks (board_id)
     WHERE human_viewed_at IS NULL AND source->>'type' IN ('mcp', 'api')
       AND deleted_at IS NULL AND is_template IS NOT TRUE`,
  ]),
  sqlMigration(
    '202609170001_remote_mcp_connections',
    'scoped remote MCP connections and OAuth flows',
    [
      `CREATE TABLE IF NOT EXISTS remote_mcp_connections (
      server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE, scope_type TEXT NOT NULL CHECK (scope_type IN ('agent', 'board')),
      scope_id TEXT NOT NULL, secret TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (server_id, scope_type, scope_id)
    )`,
      `CREATE TABLE IF NOT EXISTS remote_mcp_oauth_flows (
      state_hash TEXT PRIMARY KEY, server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE, scope_type TEXT NOT NULL,
      scope_id TEXT NOT NULL, secret TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL
    )`,
      'CREATE INDEX IF NOT EXISTS idx_remote_mcp_flows_expiry ON remote_mcp_oauth_flows (expires_at)',
      `CREATE OR REPLACE FUNCTION cleanup_remote_mcp_scope() RETURNS trigger LANGUAGE plpgsql AS $$
     DECLARE kind TEXT;
     BEGIN
       kind := CASE TG_TABLE_NAME WHEN 'agents' THEN 'agent' ELSE 'board' END;
       DELETE FROM remote_mcp_connections WHERE scope_type=kind AND scope_id=OLD.id::text;
       DELETE FROM remote_mcp_oauth_flows WHERE scope_type=kind AND scope_id=OLD.id::text;
       RETURN OLD;
     END; $$`,
      'DROP TRIGGER IF EXISTS cleanup_remote_mcp_agent ON agents',
      'CREATE TRIGGER cleanup_remote_mcp_agent AFTER DELETE ON agents FOR EACH ROW EXECUTE FUNCTION cleanup_remote_mcp_scope()',
      'DROP TRIGGER IF EXISTS cleanup_remote_mcp_board ON boards',
      'CREATE TRIGGER cleanup_remote_mcp_board AFTER DELETE ON boards FOR EACH ROW EXECUTE FUNCTION cleanup_remote_mcp_scope()',
    ]
  ),

  // Comments get their own column, separate from the description. Until now an
  // agent's update_task summary was appended to `text` behind a
  // `\n\n---\n**[Author]** …` separator; the backfill moves every such block
  // into `comments` (lib/taskComments.ts splitLegacyComments) and leaves the
  // original description in `text`.
  {
    id: '202609280001_task_comments',
    name: 'task comments column (split from the description)',
    fingerprint:
      "ALTER TABLE tasks ADD COLUMN comments JSONB DEFAULT '[]'; move legacy '\\n\\n---\\n**[Author]**' blocks from text to comments",
    up: async db => {
      await db.query("ALTER TABLE tasks ADD COLUMN IF NOT EXISTS comments JSONB DEFAULT '[]'");
      await backfillTaskComments(db);
    },
  },

  // Repo-relative files attached to a task, added to the executing agent's context.
  {
    id: '202609300001_task_context_files',
    name: 'task context_files column',
    fingerprint: "ALTER TABLE tasks ADD COLUMN context_files JSONB DEFAULT '[]'",
    up: async db => {
      await db.query("ALTER TABLE tasks ADD COLUMN IF NOT EXISTS context_files JSONB DEFAULT '[]'");
    },
  },

  // Real files attached to a task (lib/taskAttachments.ts), replacing the
  // repo-path list above, which is dropped.
  sqlMigration('202609300002_task_attachments', 'task_attachments table, drop context_files', [
    `CREATE TABLE IF NOT EXISTS task_attachments (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      filename TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
      size INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      data BYTEA NOT NULL,
      uploaded_by UUID,
      uploaded_by_name TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (task_id, filename)
    )`,
    'ALTER TABLE tasks DROP COLUMN IF EXISTS context_files',
  ]),

  // One live run per agent, enforced by the database (database/tasks.ts
  // claimTaskRun): the prod and QA stacks share this DB and its agents, and an
  // in-process reservation cannot see the other stack's runs. Rows that already
  // break the rule keep only their most recent claim; the others are re-armed so
  // the workflow picks them up again. Also: the heartbeat that proves a claim
  // alive, the transition a deferred chain resumes in, and the durable copy of a
  // run's commit context.
  sqlMigration('202610010001_task_run_claims', 'one live run claim per agent', [
    'ALTER TABLE tasks ADD COLUMN IF NOT EXISTS action_heartbeat_at TIMESTAMPTZ',
    'ALTER TABLE tasks ADD COLUMN IF NOT EXISTS resume_transition_idx INTEGER',
    'ALTER TABLE tasks ADD COLUMN IF NOT EXISTS commit_run JSONB',
    // The sibling stack keeps writing claims while this runs: block its writes
    // between the dedup and the index, or a new duplicate fails the index build.
    'LOCK TABLE tasks IN SHARE ROW EXCLUSIVE MODE',
    `WITH ranked AS (
       SELECT id, ROW_NUMBER() OVER (
                PARTITION BY action_running_agent_id
                ORDER BY started_at DESC NULLS LAST, updated_at DESC NULLS LAST, id) AS rn
         FROM tasks
        WHERE action_running IS TRUE AND deleted_at IS NULL
          AND action_running_agent_id IS NOT NULL)
     UPDATE tasks t
        SET action_running = FALSE, action_running_agent_id = NULL, action_running_mode = NULL,
            pending_on_enter = CASE WHEN t.status IN ('done', 'error') THEN t.pending_on_enter
                                    ELSE t.status END,
            updated_at = NOW()
       FROM ranked WHERE t.id = ranked.id AND ranked.rn > 1`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uniq_tasks_running_agent ON tasks (action_running_agent_id)
     WHERE action_running IS TRUE AND deleted_at IS NULL`,
  ]),
  sqlMigration('202610090001_remove_agent_root_permission', 'remove agent root permission', [
    `UPDATE agents SET data = data #- '{permissions,linuxUser}'
     WHERE data->'permissions' ? 'linuxUser'`,
  ]),
  // The ownerless instance-wide ("legacy") API key is gone for good: nothing
  // accepts it any more (middleware/apiKeyAuth.ts), so any row still on disk is
  // a dead secret. Delete it (and any half-written row without a scope), then
  // make owner and scope mandatory so such a row can never be written again.
  sqlMigration('202610160001_remove_legacy_api_keys', 'remove the legacy ownerless API key', [
    'DELETE FROM api_keys WHERE user_id IS NULL OR scope IS NULL',
    'ALTER TABLE api_keys ALTER COLUMN user_id SET NOT NULL',
    'ALTER TABLE api_keys ALTER COLUMN scope SET NOT NULL',
  ]),
  // A new account signing in through an OAuth provider waits for an admin
  // (routes/authLogin.ts findOrCreateOAuthUser). The DEFAULT grandfathers every
  // existing row — and every non-OAuth creation — as approved.
  sqlMigration('202610200001_users_approval_status', 'admin approval of new OAuth accounts', [
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS approval_status TEXT NOT NULL DEFAULT 'approved'
     CHECK (approval_status IN ('approved', 'pending', 'rejected'))`,
  ]),
  // Per-task cost attribution: recordTokenUsage stamps each row with the task
  // the agent was executing at that moment (see TASK_FOR_AGENT_SQL). Rows
  // written before this column existed stay NULL and are attributed by the
  // task's execution windows instead (getTaskTokenUsage).
  sqlMigration('202610250001_token_usage_task_id', 'token usage attributed to a task', [
    'ALTER TABLE token_usage_log ADD COLUMN IF NOT EXISTS task_id UUID',
    'CREATE INDEX IF NOT EXISTS idx_token_usage_task ON token_usage_log(task_id) WHERE task_id IS NOT NULL',
  ]),
  // Drive/OneDrive items written by an agent during a task's runs
  // (services/taskStorageChanges.ts), listed in the task's Modifications tab.
  sqlMigration('202610250002_task_storage_changes', 'cloud storage changes made by a task', [
    "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS storage_changes JSONB DEFAULT '[]'",
  ]),
  // Column auto-retry (workflow/columnAutoRetry.ts): when the task entered its
  // current column, and the re-run timer of that column. A trigger resets both on
  // every status change, so none of the many code paths that move a task has to.
  sqlMigration('202611190001_task_column_timer', 'column entry time and auto-retry timer', [
    'ALTER TABLE tasks ADD COLUMN IF NOT EXISTS column_entered_at TIMESTAMPTZ',
    'ALTER TABLE tasks ADD COLUMN IF NOT EXISTS column_timer JSONB',
    'UPDATE tasks SET column_entered_at = COALESCE(updated_at, created_at, NOW()) WHERE column_entered_at IS NULL',
    `CREATE OR REPLACE FUNCTION reset_task_column_timer() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN
       IF TG_OP = 'INSERT' THEN
         NEW.column_entered_at := COALESCE(NEW.column_entered_at, NOW());
       ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
         NEW.column_entered_at := NOW();
         NEW.column_timer := NULL;
       END IF;
       RETURN NEW;
     END; $$`,
    'DROP TRIGGER IF EXISTS reset_task_column_timer ON tasks',
    'CREATE TRIGGER reset_task_column_timer BEFORE INSERT OR UPDATE ON tasks FOR EACH ROW EXECUTE FUNCTION reset_task_column_timer()',
  ]),
  sqlMigration('202611250001_auth_browser_sessions', 'encrypted shared browser sessions', [
    `CREATE TABLE IF NOT EXISTS auth_browser_sessions (
       environment TEXT NOT NULL,
       session_key TEXT NOT NULL,
       ciphertext TEXT NOT NULL,
       updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       PRIMARY KEY (environment, session_key)
     )`,
  ]),
  sqlMigration(
    '202611270001_auth_browser_credentials',
    'encrypted sign-in credentials for automatic browser re-login',
    [
      `CREATE TABLE IF NOT EXISTS auth_browser_credentials (
         environment TEXT NOT NULL,
         session_key TEXT NOT NULL,
         ciphertext TEXT NOT NULL,
         updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         PRIMARY KEY (environment, session_key)
       )`,
    ]
  ),
  sqlMigration('202611280001_social_channels', 'board video campaigns and delivery receipts', [
    `CREATE TABLE social_channels (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       environment TEXT NOT NULL,
       board_id UUID NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
       provider TEXT NOT NULL CHECK (provider IN ('instagram','youtube')),
       catalog_url TEXT NOT NULL,
       interval_hours INTEGER NOT NULL CHECK (interval_hours BETWEEN 1 AND 8760),
       enabled BOOLEAN NOT NULL DEFAULT FALSE,
       credential TEXT,
       account_label TEXT NOT NULL DEFAULT '',
       refresh_at TIMESTAMPTZ,
       next_run_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       last_status TEXT NOT NULL DEFAULT 'ready',
       failures INTEGER NOT NULL DEFAULT 0,
       UNIQUE (environment, board_id, provider)
     )`,
    `CREATE TABLE social_deliveries (
       channel_id UUID NOT NULL REFERENCES social_channels(id) ON DELETE CASCADE,
       clip_id TEXT NOT NULL,
       status TEXT NOT NULL CHECK (status IN ('pending','submitting','review','published','skipped')),
       sha256 TEXT,
       clip JSONB,
       checkpoint TEXT,
       remote_id TEXT,
       updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       PRIMARY KEY (channel_id, clip_id),
       UNIQUE (channel_id, sha256)
     )`,
    'CREATE INDEX social_channels_due ON social_channels (environment, next_run_at) WHERE enabled',
  ]),
  sqlMigration('202611280002_task_runner_node', 'Swarm runner placement per task', [
    'ALTER TABLE tasks ADD COLUMN IF NOT EXISTS runner_node TEXT',
  ]),
  sqlMigration('202611280003_task_runner_hardware', 'CPU and GPU requested for a task', [
    'ALTER TABLE tasks ADD COLUMN IF NOT EXISTS runner_hardware JSONB CHECK (runner_hardware IS NULL OR runner_node IS NULL)',
  ]),
  sqlMigration('202612040001_task_reasoning_effort', 'Reasoning effort override per task', [
    "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS reasoning_effort TEXT CHECK (reasoning_effort IN ('none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'))",
  ]),
  // Video campaigns move from boards to projects. Each channel takes its board's
  // project. When several boards of one project ran the same provider, the
  // connected/enabled one wins; the others (and channels whose board had no
  // project) keep their board_id and history but are detached and paused, and
  // the worker ignores them. Migrated channels drop board_id so deleting the
  // original board no longer cascades onto the project campaign.
  sqlMigration('202612190001_social_channels_project', 'video campaigns belong to projects', [
    'ALTER TABLE social_channels ADD COLUMN IF NOT EXISTS project_id UUID REFERENCES projects(id) ON DELETE CASCADE',
    'UPDATE social_channels c SET project_id = b.project_id FROM boards b WHERE b.id = c.board_id',
    `WITH ranked AS (
       SELECT id, row_number() OVER (
         PARTITION BY environment, project_id, provider
         ORDER BY (credential IS NOT NULL) DESC, enabled DESC, next_run_at DESC, id
       ) AS rn
       FROM social_channels WHERE project_id IS NOT NULL
     )
     UPDATE social_channels c SET project_id = NULL FROM ranked r WHERE r.id = c.id AND r.rn > 1`,
    "UPDATE social_channels SET enabled = false, last_status = 'paused' WHERE project_id IS NULL",
    'ALTER TABLE social_channels DROP CONSTRAINT IF EXISTS social_channels_environment_board_id_provider_key',
    'ALTER TABLE social_channels ALTER COLUMN board_id DROP NOT NULL',
    'UPDATE social_channels SET board_id = NULL WHERE project_id IS NOT NULL',
    'CREATE UNIQUE INDEX IF NOT EXISTS social_channels_project ON social_channels (environment, project_id, provider)',
  ]),
  // Prompt caching (services/promptCache.ts): the part of input_tokens read
  // from / written to the provider's prompt cache, billed at cache rates.
  sqlMigration('202612200001_token_usage_cache_tokens', 'prompt-cache token counts per usage row', [
    'ALTER TABLE token_usage_log ADD COLUMN IF NOT EXISTS cache_read_tokens INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE token_usage_log ADD COLUMN IF NOT EXISTS cache_creation_tokens INTEGER NOT NULL DEFAULT 0',
  ]),
  sqlMigration('202612200002_board_skill_loading', 'Default plugin loading mode per board', [
    "ALTER TABLE boards ADD COLUMN IF NOT EXISTS skill_loading TEXT NOT NULL DEFAULT 'eager' CHECK (skill_loading IN ('eager', 'lazy'))",
  ]),
  // Lazy plugin loading by default (agentManager/skillLoading.ts). The column
  // default above filled every board with 'eager' hours earlier, so no board
  // chose it. Built-in plugins lose the `pinned` flag their first reseed
  // persisted: skillManager re-derives it from data/skills.ts, where only
  // plugins without an MCP server to gate stay pinned.
  sqlMigration('202612200003_lazy_skill_loading_default', 'Lazy plugin loading by default', [
    "ALTER TABLE boards ALTER COLUMN skill_loading SET DEFAULT 'lazy'",
    "UPDATE boards SET skill_loading = 'lazy' WHERE skill_loading = 'eager'",
    "UPDATE skills SET data = data - 'pinned' WHERE data->>'builtin' = 'true' AND data ? 'pinned'",
  ]),
  // Azure CLI loads on demand like other plugins. Its seeded pin was re-saved
  // by the reseed that followed the migration above.
  sqlMigration('202612200004_azure_cli_on_demand', 'Azure CLI plugin loads on demand', [
    "UPDATE skills SET data = data - 'pinned' WHERE id = 'skill-azure-cli'",
  ]),
  // These boards inherit project access. Keep them out of the Kanban table,
  // whose IDs are also valid task, agent and plugin assignment targets.
  sqlMigration('202612230001_project_boards', 'Typed project boards and existing campaigns', [
    `CREATE TABLE project_boards (
       id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
       project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
       type TEXT NOT NULL CHECK (type IN ('video_campaign')),
       UNIQUE (project_id, type)
     )`,
    `INSERT INTO project_boards (project_id, type)
     SELECT DISTINCT project_id, 'video_campaign' FROM social_channels WHERE project_id IS NOT NULL`,
  ]),
  sqlMigration('202612270001_task_dependencies', 'Dependencies between tasks of a board', [
    "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS dependencies JSONB NOT NULL DEFAULT '[]'::jsonb",
  ]),
  // Optimistic concurrency on agents (docs/adr/0002-ecritures-concurrentes-agents.md).
  // A writer that knows `version` changes it. One that does not (the previous API
  // version, still running during the rollout) rewrites `data` whole from its own
  // memory: `unversioned_data` is the last such copy, so a field equal to it was
  // not touched by that writer and must not revert a newer value. The merge is
  // limited to the API's own sessions: a manual UPDATE is taken literally.
  sqlMigration('202612290001_agent_versions', 'versioned agent writes', [
    'ALTER TABLE agents ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1',
    'ALTER TABLE agents ADD COLUMN IF NOT EXISTS unversioned_data JSONB',
    'ALTER TABLE agents ADD COLUMN IF NOT EXISTS unversioned_version INTEGER',
    "ALTER TABLE agents ADD COLUMN IF NOT EXISTS unversioned_conflicts TEXT[] NOT NULL DEFAULT '{}'",
    `CREATE OR REPLACE FUNCTION track_agent_version() RETURNS trigger LANGUAGE plpgsql AS $$
     DECLARE
       context_fields CONSTANT TEXT[] := ARRAY['project', 'projectChangedAt', 'securityProfile',
         'conversationHistory', 'runnerSessions', 'loadedSkills', '_compactionArmed'];
       runtime_fields CONSTANT TEXT[] := ARRAY['status', 'currentTask', 'currentThinking', 'updatedAt'];
       written JSONB := NEW.data;
       known JSONB;
       merged JSONB;
       field TEXT;
       context_written BOOLEAN;
       replaced TEXT[] := '{}';
     BEGIN
       IF NEW.version IS DISTINCT FROM OLD.version THEN
         NEW.version := OLD.version + 1;
         NEW.unversioned_data := COALESCE(OLD.unversioned_data, OLD.data);
         RETURN NEW;
       END IF;

       NEW.version := OLD.version + 1;
       NEW.unversioned_version := NEW.version;
       IF OLD.unversioned_version IS DISTINCT FROM OLD.version THEN
         NEW.unversioned_conflicts := '{}';
       END IF;
       IF written = OLD.data OR current_setting('application_name') NOT LIKE 'pulsarteam-api%' THEN
         RETURN NEW;
       END IF;

       known := COALESCE(OLD.unversioned_data, OLD.data);
       NEW.unversioned_data := written;
       IF known = OLD.data THEN
         RETURN NEW;
       END IF;

       merged := written;
       -- The conversation, its repo and its security profile are never mixed.
       -- JSON null and absent are the same: loading an agent turns one into the other.
       SELECT bool_or(NULLIF(written->f, 'null') IS DISTINCT FROM NULLIF(known->f, 'null')) INTO context_written
         FROM unnest(context_fields) AS f;
       FOR field IN SELECT jsonb_object_keys(OLD.data || written) LOOP
         IF NULLIF(written->field, 'null') IS NOT DISTINCT FROM NULLIF(OLD.data->field, 'null') THEN
           CONTINUE;
         END IF;
         IF (field = ANY(context_fields) AND NOT context_written)
            OR (field <> ALL(context_fields)
                AND NULLIF(written->field, 'null') IS NOT DISTINCT FROM NULLIF(known->field, 'null')) THEN
           merged := merged - field;
           IF OLD.data ? field THEN
             merged := merged || jsonb_build_object(field, OLD.data->field);
           END IF;
           IF field = 'ownerId' THEN NEW.owner_id := OLD.owner_id; END IF;
           IF field = 'boardId' THEN NEW.board_id := OLD.board_id; END IF;
         ELSIF NULLIF(OLD.data->field, 'null') IS DISTINCT FROM NULLIF(known->field, 'null')
               AND field <> ALL(runtime_fields) AND left(field, 1) <> '_' THEN
           replaced := replaced || field;
         END IF;
       END LOOP;
       NEW.data := merged;
       NEW.unversioned_conflicts := ARRAY(
         SELECT DISTINCT unnest(NEW.unversioned_conflicts || replaced));
       RETURN NEW;
     END; $$`,
    'DROP TRIGGER IF EXISTS track_agent_version ON agents',
    'CREATE TRIGGER track_agent_version BEFORE UPDATE ON agents FOR EACH ROW EXECUTE FUNCTION track_agent_version()',
  ]),
  // Mirror agentMerge.resolveContext for pre-version API processes. Their
  // full-row UPSERT never goes through the TypeScript merge.
  sqlMigration(
    '202612290002_agent_context',
    'merge agent repo and security profile independently',
    [
      `CREATE OR REPLACE FUNCTION track_agent_version() RETURNS trigger LANGUAGE plpgsql AS $$
     DECLARE
       conversation CONSTANT TEXT[] := ARRAY['conversationHistory', 'runnerSessions', 'loadedSkills', '_compactionArmed'];
       runtime_fields CONSTANT TEXT[] := ARRAY['status', 'currentTask', 'currentThinking', 'updatedAt'];
       written JSONB := NEW.data;
       known JSONB := COALESCE(OLD.unversioned_data, OLD.data);
       merged JSONB := written;
       field TEXT;
       keep_db BOOLEAN;
       db_project JSONB;
       db_profile JSONB;
       project JSONB;
       profile JSONB;
       matches_db BOOLEAN;
       matches_writer BOOLEAN;
       replaced TEXT[] := '{}';
     BEGIN
       IF NEW.version IS DISTINCT FROM OLD.version THEN
         NEW.version := OLD.version + 1;
         NEW.unversioned_data := known;
         RETURN NEW;
       END IF;

       NEW.version := OLD.version + 1;
       NEW.unversioned_version := NEW.version;
       IF OLD.unversioned_version IS DISTINCT FROM OLD.version THEN
         NEW.unversioned_conflicts := '{}';
       END IF;
       IF written = OLD.data OR current_setting('application_name') NOT LIKE 'pulsarteam-api%' THEN
         RETURN NEW;
       END IF;
       NEW.unversioned_data := written;
       IF known = OLD.data THEN RETURN NEW; END IF;

       -- A repo change says nothing about leaving confinement. An explicit
       -- removal also loses to a concurrently replaced external profile.
       db_project := NULLIF(OLD.data->'project', 'null');
       db_profile := NULLIF(OLD.data->'securityProfile', 'null');
       project := NULLIF(written->'project', 'null');
       profile := NULLIF(written->'securityProfile', 'null');
       IF project IS NOT DISTINCT FROM NULLIF(known->'project', 'null') THEN
         project := db_project;
       END IF;
       IF profile IS NOT DISTINCT FROM NULLIF(known->'securityProfile', 'null')
          OR (profile IS NULL AND db_profile IS DISTINCT FROM NULLIF(known->'securityProfile', 'null')) THEN
         profile := db_profile;
       END IF;
       matches_db := project IS NOT DISTINCT FROM db_project AND profile IS NOT DISTINCT FROM db_profile;
       matches_writer := project IS NOT DISTINCT FROM NULLIF(written->'project', 'null')
                     AND profile IS NOT DISTINCT FROM NULLIF(written->'securityProfile', 'null');
       IF NOT matches_db AND NOT matches_writer THEN
         merged := (merged - conversation) || '{"conversationHistory":[],"runnerSessions":{}}'::jsonb;
       END IF;

       FOR field IN SELECT jsonb_object_keys(OLD.data || written) LOOP
         IF field = ANY(conversation) AND NOT matches_db AND NOT matches_writer THEN
           IF left(field, 1) <> '_' AND (NULLIF(OLD.data->field, 'null') IS DISTINCT FROM merged->field
              OR NULLIF(written->field, 'null') IS DISTINCT FROM merged->field) THEN
             replaced := replaced || field;
           END IF;
           CONTINUE;
         END IF;
         IF NULLIF(written->field, 'null') IS NOT DISTINCT FROM NULLIF(OLD.data->field, 'null') THEN
           CONTINUE;
         END IF;
         keep_db := CASE
           WHEN field = 'securityProfile' THEN profile IS NOT DISTINCT FROM db_profile
           WHEN field = 'projectChangedAt' AND db_project IS DISTINCT FROM NULLIF(written->'project', 'null')
             THEN project IS NOT DISTINCT FROM db_project
           WHEN field = ANY(conversation) AND matches_db <> matches_writer THEN matches_db
           ELSE NULLIF(written->field, 'null') IS NOT DISTINCT FROM NULLIF(known->field, 'null')
         END;
         IF keep_db THEN
           merged := merged - field;
           IF OLD.data ? field THEN merged := merged || jsonb_build_object(field, OLD.data->field); END IF;
           IF field = 'ownerId' THEN NEW.owner_id := OLD.owner_id; END IF;
           IF field = 'boardId' THEN NEW.board_id := OLD.board_id; END IF;
         END IF;
         -- Record only the names of discarded edits, whichever side won.
         IF NULLIF((CASE WHEN keep_db THEN written ELSE OLD.data END)->field, 'null')
            IS DISTINCT FROM NULLIF(known->field, 'null')
            AND field <> ALL(runtime_fields) AND left(field, 1) <> '_' THEN
           replaced := replaced || field;
         END IF;
       END LOOP;
       NEW.data := merged;
       NEW.unversioned_conflicts := ARRAY(
         SELECT DISTINCT unnest(NEW.unversioned_conflicts || replaced));
       RETURN NEW;
     END; $$`,
    ]
  ),
  // `unversioned_data` was one reference copy for every version-unaware process,
  // so an old instance was compared with what ANOTHER one had written, and its
  // stale values passed for edits. Now there is one copy per process, told apart
  // by address (`agent_writer`). A process that has not written yet, or cannot be
  // told apart, is checked against the values each field had before: such a value
  // is stale, not an edit, and any doubt is reported in `unversioned_conflicts`.
  // Only hashes are stored: agent fields hold secrets and whole conversations.
  sqlMigration('202612290003_agent_writers', 'one reference copy per version-unaware writer', [
    'LOCK TABLE agents IN SHARE ROW EXCLUSIVE MODE',
    `CREATE TABLE agent_writer_copies (
       agent_id UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
       writer TEXT NOT NULL,
       version INTEGER NOT NULL,
       hashes JSONB NOT NULL,
       PRIMARY KEY (agent_id, writer)
     )`,
    // version: the write that replaced the value. hash '*': values not recorded.
    `CREATE TABLE agent_past_values (
       agent_id UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
       field TEXT NOT NULL,
       hash TEXT NOT NULL,
       version INTEGER NOT NULL,
       PRIMARY KEY (agent_id, field, hash)
     )`,
    // JSON null and absent are the same: loading an agent turns one into the other.
    `CREATE FUNCTION agent_field_hash(value JSONB) RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
       SELECT md5(COALESCE(NULLIF(value, 'null')::text, '')) $$`,
    // NULL when no address identifies the process: a socket, or a loopback
    // address, which every process of a host shares.
    `CREATE FUNCTION agent_writer() RETURNS TEXT LANGUAGE sql STABLE AS $$
       SELECT CASE WHEN NOT inet_client_addr() <<= '127.0.0.0/8' AND inet_client_addr() <> '::1'
         THEN current_setting('application_name') || '@' || host(inet_client_addr()) END $$`,
    // Earlier writes were not recorded, field '*' stands for all of them.
    `INSERT INTO agent_past_values (agent_id, field, hash, version)
       SELECT id, '*', '*', version FROM agents WHERE version > 1`,
    `INSERT INTO agent_past_values (agent_id, field, hash, version)
       SELECT a.id, f, agent_field_hash(a.unversioned_data->f), a.version
         FROM agents a, jsonb_object_keys(a.data || a.unversioned_data) AS f
        WHERE NULLIF(a.unversioned_data->f, 'null') IS DISTINCT FROM NULLIF(a.data->f, 'null')
          AND f NOT IN ('status', 'currentTask', 'currentThinking', 'updatedAt') AND left(f, 1) <> '_'`,
    `CREATE OR REPLACE FUNCTION track_agent_version() RETURNS trigger LANGUAGE plpgsql AS $$
     DECLARE
       conversation CONSTANT TEXT[] := ARRAY['conversationHistory', 'runnerSessions', 'loadedSkills', '_compactionArmed'];
       runtime_fields CONSTANT TEXT[] := ARRAY['status', 'currentTask', 'currentThinking', 'updatedAt'];
       past_versions CONSTANT INTEGER := 2000;
       written JSONB := NEW.data;
       merged JSONB := written;
       process TEXT;
       copy_hashes JSONB;
       copy_version INTEGER;
       name TEXT;
       written_hash TEXT;
       past_version INTEGER;
       untouched TEXT[] := '{}';      -- differs from the row, but not edited by this writer
       changed_elsewhere TEXT[] := '{}'; -- the row moved on since the writer's copy
       keep_db BOOLEAN;
       db_project JSONB := NULLIF(OLD.data->'project', 'null');
       db_profile JSONB := NULLIF(OLD.data->'securityProfile', 'null');
       project JSONB := NULLIF(written->'project', 'null');
       profile JSONB := NULLIF(written->'securityProfile', 'null');
       matches_db BOOLEAN;
       matches_writer BOOLEAN;
       replaced TEXT[] := '{}';
     BEGIN
       IF NEW.version IS DISTINCT FROM OLD.version THEN
         NEW.version := OLD.version + 1;
       ELSE
         NEW.version := OLD.version + 1;
         NEW.unversioned_version := NEW.version;
         IF OLD.unversioned_version IS DISTINCT FROM OLD.version THEN
           NEW.unversioned_conflicts := '{}';
         END IF;

         -- A manual UPDATE is taken literally.
         IF current_setting('application_name') LIKE 'pulsarteam-api%' THEN
           process := agent_writer();
           SELECT c.hashes, c.version INTO copy_hashes, copy_version
             FROM agent_writer_copies c WHERE c.agent_id = OLD.id AND c.writer = process;

           FOR name IN SELECT jsonb_object_keys(OLD.data || written) LOOP
             IF NULLIF(written->name, 'null') IS NOT DISTINCT FROM NULLIF(OLD.data->name, 'null') THEN
               CONTINUE;
             END IF;
             written_hash := agent_field_hash(written->name);
             SELECT p.version INTO past_version FROM agent_past_values p
              WHERE p.agent_id = OLD.id AND p.field = name AND p.hash = written_hash;
             IF copy_hashes IS NULL THEN
               IF past_version IS NOT NULL THEN untouched := untouched || name; END IF;
               IF EXISTS (SELECT 1 FROM agent_past_values p WHERE p.agent_id = OLD.id
                           AND p.field IN (name, '*')) THEN
                 changed_elsewhere := changed_elsewhere || name;
               END IF;
             ELSE
               -- A value the row had only after the writer's copy: the process
               -- restarted under the same address and loaded it from there.
               IF written_hash = COALESCE(copy_hashes->>name, agent_field_hash(NULL))
                  OR past_version > copy_version THEN
                 untouched := untouched || name;
               END IF;
               IF agent_field_hash(OLD.data->name) <> COALESCE(copy_hashes->>name, agent_field_hash(NULL)) THEN
                 changed_elsewhere := changed_elsewhere || name;
               END IF;
             END IF;
           END LOOP;

           -- A repo change says nothing about leaving confinement. An explicit
           -- removal also loses to a concurrently replaced external profile.
           IF 'project' = ANY(untouched) THEN project := db_project; END IF;
           IF 'securityProfile' = ANY(untouched)
              OR (profile IS NULL AND 'securityProfile' = ANY(changed_elsewhere)) THEN
             profile := db_profile;
           END IF;
           matches_db := project IS NOT DISTINCT FROM db_project AND profile IS NOT DISTINCT FROM db_profile;
           matches_writer := project IS NOT DISTINCT FROM NULLIF(written->'project', 'null')
                         AND profile IS NOT DISTINCT FROM NULLIF(written->'securityProfile', 'null');
           IF NOT matches_db AND NOT matches_writer THEN
             merged := (merged - conversation) || '{"conversationHistory":[],"runnerSessions":{}}'::jsonb;
           END IF;

           FOR name IN SELECT jsonb_object_keys(OLD.data || written) LOOP
             IF name = ANY(conversation) AND NOT matches_db AND NOT matches_writer THEN
               IF left(name, 1) <> '_' AND (NULLIF(OLD.data->name, 'null') IS DISTINCT FROM merged->name
                  OR NULLIF(written->name, 'null') IS DISTINCT FROM merged->name) THEN
                 replaced := replaced || name;
               END IF;
               CONTINUE;
             END IF;
             IF NULLIF(written->name, 'null') IS NOT DISTINCT FROM NULLIF(OLD.data->name, 'null') THEN
               CONTINUE;
             END IF;
             keep_db := CASE
               WHEN name = 'securityProfile' THEN profile IS NOT DISTINCT FROM db_profile
               WHEN name = 'projectChangedAt' AND db_project IS DISTINCT FROM NULLIF(written->'project', 'null')
                 THEN project IS NOT DISTINCT FROM db_project
               WHEN name = ANY(conversation) AND matches_db <> matches_writer THEN matches_db
               ELSE name = ANY(untouched)
             END;
             IF keep_db THEN
               merged := merged - name;
               IF OLD.data ? name THEN merged := merged || jsonb_build_object(name, OLD.data->name); END IF;
               IF name = 'ownerId' THEN NEW.owner_id := OLD.owner_id; END IF;
               IF name = 'boardId' THEN NEW.board_id := OLD.board_id; END IF;
             END IF;
             -- Names only. Without a copy to compare with, a discarded value may
             -- have been a deliberate return to an old one: report it as well.
             IF name <> ALL(runtime_fields) AND left(name, 1) <> '_' AND (CASE
                  WHEN NOT keep_db THEN name = ANY(changed_elsewhere)
                  ELSE copy_hashes IS NULL
                    OR agent_field_hash(written->name) <> COALESCE(copy_hashes->>name, agent_field_hash(NULL))
                END) THEN
               replaced := replaced || name;
             END IF;
           END LOOP;
           NEW.data := merged;
           NEW.unversioned_conflicts := ARRAY(
             SELECT DISTINCT unnest(NEW.unversioned_conflicts || replaced));

           -- What this process holds in memory, not what was stored.
           IF process IS NOT NULL THEN
             INSERT INTO agent_writer_copies (agent_id, writer, version, hashes)
               SELECT OLD.id, process, NEW.version, COALESCE(jsonb_object_agg(e.key, agent_field_hash(e.value)), '{}')
                 FROM jsonb_each(written) e
               ON CONFLICT (agent_id, writer) DO UPDATE SET version = EXCLUDED.version, hashes = EXCLUDED.hashes;
           END IF;
         END IF;
       END IF;

       INSERT INTO agent_past_values (agent_id, field, hash, version)
         SELECT OLD.id, k, agent_field_hash(OLD.data->k), NEW.version
           FROM jsonb_object_keys(OLD.data || NEW.data) AS k
          WHERE NULLIF(OLD.data->k, 'null') IS DISTINCT FROM NULLIF(NEW.data->k, 'null')
            AND k <> ALL(runtime_fields) AND left(k, 1) <> '_'
         ON CONFLICT (agent_id, field, hash) DO UPDATE SET version = EXCLUDED.version;
       -- Bound the history, leaving a mark so that a doubt is still reported.
       IF NEW.version % 200 = 0 THEN
         WITH gone AS (
           DELETE FROM agent_past_values p
            WHERE p.agent_id = OLD.id AND p.hash <> '*' AND p.version < NEW.version - past_versions
           RETURNING p.field)
         INSERT INTO agent_past_values (agent_id, field, hash, version)
           SELECT DISTINCT OLD.id, gone.field, '*', NEW.version FROM gone
           ON CONFLICT DO NOTHING;
       END IF;
       RETURN NEW;
     END; $$`,
    'ALTER TABLE agents DROP COLUMN unversioned_data',
  ]),
  // A process that loads a row after a version-unaware write has nothing to merge,
  // so it must learn from the row itself that a conflict is still unreported.
  // `unversioned_reported` is the last `unversioned_version` whose conflicts an
  // instance reported. `version` cannot tell: plain SQL and instances older than
  // this column bump it without reporting. NULL on existing rows: their conflicts are reported once more.
  sqlMigration('202612290004_agent_conflict_reports', 'track reported legacy conflicts', [
    'ALTER TABLE agents ADD COLUMN IF NOT EXISTS unversioned_reported INTEGER',
    // track_agent_version() starts a new list after a version-aware write. Keep
    // the names nobody reported. Runs after it: triggers fire in name order.
    `CREATE FUNCTION keep_unreported_agent_conflicts() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN
       NEW.unversioned_conflicts := ARRAY(
         SELECT DISTINCT unnest(OLD.unversioned_conflicts || NEW.unversioned_conflicts));
       RETURN NEW;
     END; $$`,
    `CREATE TRIGGER track_agent_version_unreported BEFORE UPDATE ON agents FOR EACH ROW
       WHEN (NEW.unversioned_version IS DISTINCT FROM OLD.unversioned_version
         AND OLD.unversioned_version > COALESCE(OLD.unversioned_reported, 0))
       EXECUTE FUNCTION keep_unreported_agent_conflicts()`,
  ]),
];

/** Move legacy appended notes out of `text` into `comments` (see migration above). */
export async function backfillTaskComments(db: Queryable) {
  const { rows } = await db.query(
    `SELECT id, text, history, comments, updated_at FROM tasks
      WHERE position(E'\\n\\n---\\n**[' in text) > 0`
  );
  let moved = 0;
  for (const row of rows as any[]) {
    const fallbackAt = row.updated_at
      ? new Date(row.updated_at).toISOString()
      : new Date().toISOString();
    const split = splitLegacyComments(row.text, row.history, fallbackAt);
    if (!split.comments.length) continue;
    const existing = Array.isArray(row.comments) ? row.comments : [];
    await db.query('UPDATE tasks SET text = $2, comments = $3::jsonb WHERE id = $1', [
      row.id,
      split.text,
      JSON.stringify([...split.comments, ...existing]),
    ]);
    moved++;
  }
  if (moved) console.log(`   ↳ moved legacy comments out of ${moved} task description(s)`);
}

/**
 * Apply pending migrations on a session the CALLER owns.
 *
 * It takes a connected client, not a Pool, and neither acquires nor releases
 * one. Two reasons, and the second is why this signature is not negotiable:
 *
 *  - `pg_advisory_lock` is SESSION-scoped, and every migration below runs in an
 *    explicit BEGIN/COMMIT. Both are only meaningful if the lock, the DDL and
 *    the bookkeeping insert share one connection. Taking our own would let the
 *    caller's session and ours diverge.
 *  - initDatabase runs the whole bootstrap on one dedicated connection that it
 *    has set `statement_timeout = 0` on, because a backfilling ALTER
 *    legitimately outruns the 30s cap the pool applies to API traffic. That
 *    opt-out is session-scoped too, so a connection of our own would silently
 *    run the migrations under the wrong limit.
 *
 * This used to take the Pool and call `pool.connect()` itself. When the
 * bootstrap connection was introduced, the caller started passing that client
 * straight through — and `.connect()` on an already-connected client throws
 * "Client has already been connected. You cannot reuse a client.", which
 * failed every boot attempt and left the API running with no database.
 */
export async function runMigrations(client: Queryable, migrations: Migration[] = MIGRATIONS) {
  try {
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [MIGRATION_LOCK_KEY]);
    await ensureMigrationTable(client);

    const appliedResult = await client.query('SELECT id, checksum FROM schema_migrations');
    const applied = new Map(appliedResult.rows.map((row: any) => [row.id, row.checksum]));

    for (const migration of migrations) {
      const expectedChecksum = checksum(migration);
      const appliedChecksum = applied.get(migration.id);
      if (appliedChecksum) {
        if (appliedChecksum !== expectedChecksum) {
          throw new Error(`Migration ${migration.id} checksum changed after it was applied`);
        }
        continue;
      }

      console.log(`⏫ Applying migration ${migration.id} — ${migration.name}`);
      if (migration.transaction === false) {
        await migration.up(client);
        await client.query(
          'INSERT INTO schema_migrations (id, name, checksum) VALUES ($1, $2, $3)',
          [migration.id, migration.name, expectedChecksum]
        );
      } else {
        await client.query('BEGIN');
        try {
          await migration.up(client);
          await client.query(
            'INSERT INTO schema_migrations (id, name, checksum) VALUES ($1, $2, $3)',
            [migration.id, migration.name, expectedChecksum]
          );
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          throw err;
        }
      }
    }

    console.log('✅ Database migrations ready');
  } finally {
    // The session belongs to the caller: unlock, but never release it here.
    await client
      .query('SELECT pg_advisory_unlock(hashtext($1))', [MIGRATION_LOCK_KEY])
      .catch(() => {});
  }
}

export const schemaMigrationsForTest = MIGRATIONS;

export async function runSchemaMigrations(client: Queryable) {
  return runMigrations(client, MIGRATIONS);
}
