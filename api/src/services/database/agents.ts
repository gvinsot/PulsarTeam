import { getPool } from './connection.js';
import { errorMessage } from '../../lib/errors.js';
import { mergeAgent } from './agentMerge.js';

/**
 * What persistence needs off an agent. The object is stored whole in the
 * `data` JSONB column and these three fields are mirrored into indexed
 * columns; `saveAgent` accepts this narrow shape so a caller can persist a
 * partially-built agent without satisfying the whole record.
 */
type PersistableAgent = {
  id: string;
  ownerId?: string | null;
  boardId?: string | null;
  persistenceError?: string;
};

/**
 * The canonical agent record — what `agentManager.agents` holds and what every
 * consumer of an agent reads.
 *
 * Unlike `TaskRow`/`Task`, there is no column-by-column mapping to derive from:
 * an agent is stored WHOLE in the `agents.data` JSONB column, so this declares
 * the fields the codebase actually reads rather than a schema. The index
 * signature carries the rest — reading an undeclared field yields `unknown`
 * instead of silently `any`, so it has to be narrowed at the point of use. Add
 * a field here when you need it typed.
 */
export interface Agent {
  runnerNode?: string | null;
  id: string;
  name: string;
  role?: string;
  status?: string;
  enabled?: boolean;
  ownerId?: string | null;
  boardId?: string | null;
  /** Repo the agent is currently working in ("owner/repo"), null when none. */
  project: string | null;
  runner?: string | null;
  permissions?: unknown;
  llmConfigId?: string | null;
  contextLength?: number;
  conversationHistory?: unknown[];
  // Per-agent LLM overrides, used when the agent names no llmConfigId (or as
  // the ceiling when it does) — see AgentManager.resolveLlmConfig.
  maxTokens?: number;
  isReasoning?: boolean;
  reasoningEffort?: import('../../schemas/reasoningEffort.js').ReasoningEffort | null;
  skillLoading?: 'eager' | 'lazy' | null;
  pinnedSkills?: string[];
  loadedSkills?: { taskId: string | null; ids: string[] };
  /** Native tool loop round budget; null/absent = LLM config, then 40 (agentManager/loopGuard.ts). */
  maxToolRounds?: number | null;
  temperature?: number | null;
  costPerInputToken?: number | null;
  costPerOutputToken?: number | null;
  /** Realtime voice name (OpenAI realtime sessions) — see routes/realtime.ts. */
  voice?: string | null;
  /** Per-agent TTS voice override — see routes/externalVoice.ts. */
  ttsVoiceId?: string | null;
  [key: string]: unknown;
}

/**
 * An `agents` row as the queries below select it: the whole agent object in
 * `data`, plus the indexed `board_id` column when the query asks for it.
 */
interface AgentRow {
  data: Agent;
  board_id?: string | null;
  owner_id?: string | null;
  version?: number;
  /** Conflicts of version-unaware writes that no instance has reported yet. */
  unreported_conflicts?: string[] | null;
}

/**
 * Convert an `agents` row to the in-memory agent object.
 *
 * `board_id` and `owner_id` are MIRRORS, not separate facts: `saveAgent` writes
 * each column and its JSONB copy from the same object, in the same statement.
 * So they diverge in exactly two ways, and the `??` chain answers both:
 *
 *   1. The row predates the columns (migrations.ts, 202601010003 added owner_id
 *      and board_id). The column is NULL and the JSONB copy is the only record
 *      of the owner, so a NULL column must NOT win — letting it win would
 *      orphan every agent created before that migration.
 *   2. Something wrote the column alone. `owner_id` is
 *      `REFERENCES users(id) ON DELETE SET NULL` (baseSchema.ts), so deleting a
 *      user NULLs it while the JSONB keeps the now-dangling id; a hand-written
 *      `UPDATE agents SET owner_id = …` does the reverse. A non-NULL column is
 *      the more recent value AND the one the foreign key vouches for, so it
 *      wins over the JSONB copy.
 *
 * That leaves one case the chain cannot decide on its own: a NULL column next
 * to a JSONB id pointing at a deleted user is byte-for-byte a case-1 legacy
 * row. The difference simply is not in this table, so it is not guessed here —
 * whoever needs it resolves the id against `users` (routes/agents.ts
 * GET /orphans, which is what the `ownerExists` flag reports).
 *
 * Every SELECT feeding this must name the columns, or the fixup silently reads
 * `undefined` and the JSONB copy always wins.
 */
export function rowToAgent(row: AgentRow): Agent {
  const agent = row.data;
  agent.boardId = row.board_id ?? agent.boardId ?? null;
  agent.ownerId = row.owner_id ?? agent.ownerId ?? null;
  return agent;
}

export async function getAllAgents(): Promise<Agent[]> {
  const pool = getPool();
  if (!pool) return [];

  try {
    const result = await pool.query<AgentRow>(
      `SELECT data, board_id, owner_id, version,
              CASE WHEN unversioned_version > COALESCE(unversioned_reported, 0)
                THEN unversioned_conflicts END AS unreported_conflicts
         FROM agents ORDER BY created_at`
    );
    return result.rows.map(row => {
      const agent = rowToAgent(row);
      // AgentManager keeps these objects and saves them back.
      if (row.version !== undefined) {
        const state = syncStateOf(agent);
        state.base = { version: row.version, json: JSON.stringify(agent) };
        state.unreported = row.unreported_conflicts ?? [];
      }
      return agent;
    });
  } catch (err) {
    console.error('Failed to load agents:', errorMessage(err));
    return [];
  }
}

export async function getAgentById(id: string): Promise<Agent | null> {
  const pool = getPool();
  if (!pool) return null;
  try {
    const result = await pool.query<AgentRow>(
      'SELECT data, board_id, owner_id FROM agents WHERE id = $1',
      [id]
    );
    const row = result.rows[0];
    if (!row) return null;
    return rowToAgent(row);
  } catch (err) {
    console.error('Failed to load agent:', errorMessage(err));
    return null;
  }
}

/**
 * Runtime-only flags that describe an in-flight operation of THIS process.
 * They must never reach the database: if the process dies mid-operation, a
 * persisted `true` would be reloaded with nothing left to clear it (e.g. the
 * "Switching repository…" overlay stuck forever after a deploy mid-clone).
 */
const TRANSIENT_AGENT_FIELDS = ['projectSwitching', 'persistenceError'] as const;

/** JSON for the `data` column, without the runtime-only fields. */
export function serializeAgentData(agent: PersistableAgent): string {
  const json = JSON.stringify(agent, function (this: unknown, key: string, value: unknown) {
    if (this === agent && (TRANSIENT_AGENT_FIELDS as readonly string[]).includes(key)) {
      return undefined;
    }
    return value;
  });
  // JSON permits NUL and lone UTF-16 surrogates; PostgreSQL JSONB rejects them.
  // Tool output (including binary file reads) can contain either. Decode only
  // affected JSON string tokens, including keys, so literal "\\u0000" source
  // text is preserved and valid surrogate pairs / emoji remain intact.
  return json.replace(/"(?:[^"\\]|\\.)*"/g, token => {
    if (!/\\u(?:0000|d[89a-f])/i.test(token)) return token;
    const value: string = JSON.parse(token);
    const safe = value
      .replaceAll('\0', '\uFFFD')
      .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
    return safe === value ? token : JSON.stringify(safe);
  });
}

// ── Concurrent writers ─────────────────────────────────────────────────────
//
// Several API processes hold the same agents in memory (prod and QA share the
// database, and two instances overlap during a deployment). A write is therefore
// conditional on the `version` this process last saw. When another writer got
// there first, the row is re-read, merged into the in-memory agent
// (agentMerge.ts) and the write is retried. A trigger (migrations 202612290003 and 0004)
// bumps `version` for writers that do not know about it. Any new SQL that
// updates `agents` must set `version = version + 1`.
// Decision record: docs/adr/0002-ecritures-concurrentes-agents.md.

/** What `saveAgent` / `refreshAgent` learned about other writers. Field names
 * only: values can be secrets. */
export interface AgentSyncEvent {
  agent: PersistableAgent;
  /** Fields replaced in memory by another process's change. */
  refreshed: string[];
  /** Fields requiring arbitration or a context reset. */
  conflicts: string[];
  /** An API version unaware of `version` wrote the row since the last sync. */
  unversionedWrite: boolean;
  /** Fields with competing edits during that write. */
  overwritten: string[];
  /** The agent was deleted elsewhere. */
  deleted: boolean;
}

let syncListener: ((event: AgentSyncEvent) => void) | null = null;

/** Called synchronously, before the merged agent is written: what the listener
 * changes on the agent is part of that write. */
export function setAgentSyncListener(listener: ((event: AgentSyncEvent) => void) | null) {
  syncListener = listener;
}

interface SyncState {
  /** Last state known to match the row. JSON text: parsed only on a conflict. */
  base: { version: number; json: string } | null;
  /** The operation in progress; the next one starts after it. */
  tail: Promise<unknown> | null;
  /** A save that has not started yet: it will include any later change. */
  queuedSave: Promise<boolean | undefined> | null;
  /** Conflicts found in the row when it was loaded, still to be reported. */
  unreported: string[];
}

const syncStates = new WeakMap<object, SyncState>();

function syncStateOf(agent: object): SyncState {
  let state = syncStates.get(agent);
  if (!state) {
    state = { base: null, tail: null, queuedSave: null, unreported: [] };
    syncStates.set(agent, state);
  }
  return state;
}

/** One database operation at a time per agent, or this process would conflict
 * with itself. Starts synchronously when nothing is running. */
function enqueue<T>(state: SyncState, operation: () => Promise<T>): Promise<T> {
  const run = state.tail ? state.tail.then(operation, operation) : operation();
  state.tail = run;
  const release = () => {
    if (state.tail === run) state.tail = null;
  };
  run.then(release, release);
  return run;
}

interface SyncRow extends AgentRow {
  version: number;
  unversioned_version: number | null;
  unversioned_conflicts: string[];
}

/** `owner_id`/`board_id` as the foreign keys see them: a NULL column next to a
 * JSONB id that no longer exists stays NULL, or the next write would fail. */
const SYNC_SELECT = `SELECT data, version, unversioned_version, unversioned_conflicts,
         COALESCE(owner_id, (SELECT u.id FROM users u WHERE u.id::text = data->>'ownerId')) AS owner_id,
         COALESCE(board_id, (SELECT b.id FROM boards b WHERE b.id::text = data->>'boardId')) AS board_id
       FROM agents`;

function notify(event: AgentSyncEvent) {
  const { agent } = event;
  if (event.deleted) {
    console.warn(`⚠️ [AgentSync] Agent ${agent.id} no longer exists in the database, not saved`);
  }
  if (event.unversionedWrite) {
    console.warn(
      `⚠️ [AgentSync] Agent ${agent.id} was written by an older API version` +
        (event.overwritten.length > 0 ? `, conflicts: ${event.overwritten.join(', ')}` : '')
    );
  }
  if (event.conflicts.length > 0) {
    console.warn(
      `⚠️ [AgentSync] Agent ${agent.id} changed in two instances, conflicts: ${event.conflicts.join(', ')}`
    );
  }
  try {
    syncListener?.(event);
  } catch (err) {
    console.error(`[AgentSync] Listener failed for agent ${agent.id}:`, errorMessage(err));
  }
}

/**
 * Report the conflicts an older API version left in the row before this process
 * loaded it. There is nothing to merge: the loaded copy already is the row.
 * Not done by `getAllAgents`, which also serves plain listings. A save or a
 * refresh does it when the owner of the agent has not.
 */
export function reportLoadedConflicts(agent: PersistableAgent) {
  const state = syncStateOf(agent);
  if (state.unreported.length === 0) return;
  const overwritten = state.unreported;
  state.unreported = [];
  notify({
    agent,
    refreshed: [],
    conflicts: [],
    unversionedWrite: true,
    overwritten,
    deleted: false,
  });
}

/** Merge a newer row into the in-memory agent. Synchronous on purpose: no
 * change made by this process can slip in between the comparison and the merge. */
function absorbRow(agent: PersistableAgent, state: SyncState, row: SyncRow) {
  const remote: Record<string, unknown> = {
    ...row.data,
    ownerId: row.owner_id ?? null,
    boardId: row.board_id ?? null,
  };
  const live = agent as unknown as Record<string, unknown>;
  const unversionedWrite =
    row.unversioned_version !== null && row.unversioned_version > (state.base?.version ?? 0);
  const overwritten = unversionedWrite ? row.unversioned_conflicts : [];
  const { changes, conflicts } = mergeAgent({
    base: state.base ? JSON.parse(state.base.json) : null,
    local: JSON.parse(serializeAgentData(agent)),
    live,
    remote,
    overwritten,
  });
  for (const [field, value] of changes) {
    if (value === undefined) delete live[field];
    else live[field] = value;
  }
  state.base = { version: row.version, json: JSON.stringify(remote) };
  notify({
    agent,
    refreshed: [...changes.keys()],
    conflicts,
    unversionedWrite,
    overwritten,
    deleted: false,
  });
}

const MAX_SAVE_ATTEMPTS = 8;

async function persistAgent(agent: PersistableAgent, state: SyncState): Promise<boolean> {
  const pool = getPool();
  if (!pool) return false;
  reportLoadedConflicts(agent);
  for (let attempt = 1; attempt <= MAX_SAVE_ATTEMPTS; attempt++) {
    const json = serializeAgentData(agent);
    const values = [agent.id, json, agent.ownerId || null, agent.boardId || null];
    // Any conflict known at `base.version` has been reported by now, and the
    // report (AgentManager's action log) is part of this write: acknowledge it.
    const written = state.base
      ? await pool.query<{ version: number }>(
          `UPDATE agents
              SET data = $2, owner_id = $3, board_id = $4, updated_at = NOW(), version = version + 1,
                  unversioned_reported = unversioned_version
            WHERE id = $1 AND version = $5
            RETURNING version`,
          [...values, state.base.version]
        )
      : await pool.query<{ version: number }>(
          `INSERT INTO agents (id, data, owner_id, board_id, updated_at)
           VALUES ($1, $2, $3, $4, NOW())
           ON CONFLICT (id) DO NOTHING
           RETURNING version`,
          values
        );
    if (written.rows[0]) {
      state.base = { version: written.rows[0].version, json };
      return true;
    }

    const current = await pool.query<SyncRow>(`${SYNC_SELECT} WHERE id = $1`, [agent.id]);
    if (current.rows[0]) {
      absorbRow(agent, state, current.rows[0]);
    } else if (state.base) {
      // Writing it back would bring a deleted agent back to life.
      notify({
        agent,
        refreshed: [],
        conflicts: [],
        unversionedWrite: false,
        overwritten: [],
        deleted: true,
      });
      return false;
    }
  }
  // Nothing is lost: the merged state is in memory and the next save retries.
  throw new Error(`still conflicting after ${MAX_SAVE_ATTEMPTS} attempts`);
}

/**
 * Persist an agent, merging what other processes wrote meanwhile INTO `agent`
 * (see above). Resolves to true once stored, false when it could not be.
 * A call made while an earlier save is still waiting to start shares it.
 */
export function saveAgent(agent: PersistableAgent): Promise<boolean | undefined> {
  if (!getPool()) return Promise.resolve(undefined);
  const state = syncStateOf(agent);
  if (state.queuedSave) return state.queuedSave;

  const waits = state.tail !== null;
  const save = enqueue(state, async () => {
    state.queuedSave = null;
    try {
      const saved = await persistAgent(agent, state);
      if (saved) delete agent.persistenceError;
      else agent.persistenceError = 'Échec de sauvegarde : cet agent n’existe plus en base.';
      return saved;
    } catch (err) {
      agent.persistenceError =
        'Échec de sauvegarde : cet historique pourrait être perdu au redémarrage.';
      console.error(`Failed to save agent ${agent.id}:`, errorMessage(err));
      return false;
    }
  });
  if (waits) state.queuedSave = save;
  return save;
}

/**
 * Bring an in-memory agent up to date without writing it. Used before a run
 * starts, where acting on another instance's outdated repo, runner node or
 * security profile would matter. A read failure keeps the current copy: the
 * conditional write still protects the row.
 */
export async function refreshAgent(agent: PersistableAgent): Promise<void> {
  const state = syncStateOf(agent);
  if (!getPool() || !state.base) return;
  await enqueue(state, async () => {
    const pool = getPool();
    if (!pool || !state.base) return;
    reportLoadedConflicts(agent);
    try {
      const result = await pool.query<SyncRow>(`${SYNC_SELECT} WHERE id = $1 AND version <> $2`, [
        agent.id,
        state.base.version,
      ]);
      if (result.rows[0]) absorbRow(agent, state, result.rows[0]);
    } catch (err) {
      console.error(`Failed to refresh agent ${agent.id}:`, errorMessage(err));
    }
  });
}

export async function deleteAgentFromDb(id: string) {
  const pool = getPool();
  if (!pool) return;

  try {
    await pool.query('DELETE FROM agents WHERE id = $1', [id]);
  } catch (err) {
    console.error('Failed to delete agent:', errorMessage(err));
  }
}

// ── Agent board_id helpers ─────────────────────────────────────────────────

export async function getAgentsByBoard(boardId: string): Promise<Agent[]> {
  const pool = getPool();
  if (!pool) return [];
  try {
    // Selects the mirrored columns and goes through rowToAgent like every other
    // listing. It used to select `data` alone, on the stated grounds that no
    // caller read ownerId — which was wrong: userProvisioning.ts:31 compares
    // `agent.ownerId` to decide whether a user already has a developer agent.
    // Reading that off the JSONB alone resurrects a deleted owner (the FK's
    // ON DELETE SET NULL clears the column but not the blob), so provisioning
    // would skip a user who no longer owns anything.
    const result = await pool.query<AgentRow>(
      'SELECT data, owner_id, board_id FROM agents WHERE board_id = $1 ORDER BY created_at',
      [boardId]
    );
    return result.rows.map(rowToAgent);
  } catch (err) {
    console.error('Failed to get agents by board:', errorMessage(err));
    return [];
  }
}
