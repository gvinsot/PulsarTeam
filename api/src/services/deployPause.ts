/**
 * Deploy pause: park the running tasks of one environment while PulsarTeam is
 * redeployed, then restart them once the new version is up.
 *
 * Driven by the PulsarCD deploy hooks (devops/docker-compose.pre.sh and
 * docker-compose.post.sh) through /api/internal/deploy-pause:
 *
 *   pause  → the pause record is written FIRST (it gates new work), then every
 *            run of the environment gets a regular Stop (persisted
 *            executionStatus='stopped', CLI interrupted, action kept armed for
 *            retry) recorded in history as by=DEPLOY_PAUSE_ACTOR.
 *   resume → the record is cleared, then each task the pause stopped is resumed
 *            like the UI's "clear stopped" — unless someone stopped or moved it
 *            since (its latest Stop is no longer the pause's).
 *
 * The record lives in the shared `settings` table, keyed per environment: the
 * old and the new replica of a start-first update, and sibling stacks (QA)
 * sharing the database, all see the same state, and only their own
 * environment's. While it is active the task loop, the recurrence scheduler and
 * run_agent start nothing new (see agentManager/tasks.ts and actionExecutor.ts).
 *
 * A pause always expires: a deploy that fails before its post hook (PulsarCD
 * skips it after a failed verification) must not leave the board frozen. The
 * task loop resumes an expired pause by itself (expireDeployPauseIfDue).
 */
import type { AgentManager } from './agentManager/index.js';
import type { Task } from './database/tasks.js';
import {
  getSettingAsync,
  setSetting,
  getRunningTasksForEnvironment,
  getTaskById,
} from './database.js';
import { getCurrentEnvironment } from '../lib/environment.js';
import { errorMessage } from '../lib/errors.js';
import { stopTaskExecution, resumeStoppedTask } from './taskControl.js';
import { isTaskRunning } from './workflow/agentSelector.js';

/** `by` of the history entries (and Stops) written by a deploy pause. */
export const DEPLOY_PAUSE_ACTOR = 'deploy-pause';
export const DEPLOY_PAUSE_DEFAULT_TTL_SECONDS = 30 * 60;
export const DEPLOY_PAUSE_MIN_TTL_SECONDS = 60;
export const DEPLOY_PAUSE_MAX_TTL_SECONDS = 6 * 60 * 60;

/** Hot paths (every task-loop tick, every run_agent) read at most this stale. */
const CACHE_MS = 3_000;

export interface DeployPauseState {
  environment: string;
  pausedAt: string;
  expiresAt: string;
  reason: string | null;
  /** Tasks this pause stopped — the only ones resume restarts. */
  taskIds: string[];
}

export interface PauseResult {
  state: DeployPauseState;
  /** Tasks stopped by this call (a repeated pause only adds new ones). */
  stopped: string[];
}

export interface ResumeResult {
  /** Whether a pause was active (or expired but not resumed yet). */
  wasPaused: boolean;
  resumed: string[];
  /** Tasks left alone: deleted, no longer stopped, or stopped by someone else since. */
  skipped: string[];
}

const settingKey = (env: string) => `deploy_pause:${env}`;

const cache = new Map<string, { state: DeployPauseState | null; at: number }>();

/** Test hook: forget cached states. */
export function _resetDeployPauseCache(): void {
  cache.clear();
}

/** Narrow a settings value (unknown, see database/settings.ts) to a pause state. */
export function parseDeployPauseState(raw: unknown): DeployPauseState | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.environment !== 'string' || typeof r.expiresAt !== 'string') return null;
  if (Number.isNaN(Date.parse(r.expiresAt))) return null;
  return {
    environment: r.environment,
    pausedAt: typeof r.pausedAt === 'string' ? r.pausedAt : r.expiresAt,
    expiresAt: r.expiresAt,
    reason: typeof r.reason === 'string' ? r.reason : null,
    taskIds: Array.isArray(r.taskIds)
      ? r.taskIds.filter((id): id is string => typeof id === 'string')
      : [],
  };
}

export function isPauseActive(state: DeployPauseState | null, now: number = Date.now()): boolean {
  return !!state && Date.parse(state.expiresAt) > now;
}

/** Clamp a requested TTL (seconds) into the accepted range. */
export function clampTtlSeconds(ttl: unknown): number {
  const n = typeof ttl === 'number' ? ttl : Number(ttl);
  if (!Number.isFinite(n) || n <= 0) return DEPLOY_PAUSE_DEFAULT_TTL_SECONDS;
  return Math.min(
    DEPLOY_PAUSE_MAX_TTL_SECONDS,
    Math.max(DEPLOY_PAUSE_MIN_TTL_SECONDS, Math.round(n))
  );
}

/** The pause record of `env` (active or expired), or null. */
export async function getDeployPause(
  env: string = getCurrentEnvironment(),
  { fresh = false }: { fresh?: boolean } = {}
): Promise<DeployPauseState | null> {
  const hit = cache.get(env);
  if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return hit.state;
  const state = parseDeployPauseState(await getSettingAsync(settingKey(env)));
  cache.set(env, { state, at: Date.now() });
  return state;
}

/** Whether new work must wait in `env` (an expired pause no longer blocks). */
export async function isDeployPaused(env: string = getCurrentEnvironment()): Promise<boolean> {
  try {
    return isPauseActive(await getDeployPause(env));
  } catch (err) {
    // Fail open: a DB hiccup must not freeze the board.
    console.error('[DeployPause] state read failed:', errorMessage(err));
    return false;
  }
}

async function writeState(env: string, state: DeployPauseState | null): Promise<void> {
  await setSetting(settingKey(env), state);
  cache.set(env, { state, at: Date.now() });
}

/** Latest 'stopped' history entry of a task, if any. */
function lastStop(task: Task) {
  const history = Array.isArray(task.history) ? task.history : [];
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i]?.type === 'stopped') return history[i];
  }
  return null;
}

/** Whether the task is still parked by the deploy pause (nobody touched it since). */
export function isStoppedByDeployPause(task: Task | null): task is Task {
  if (!task || task.deletedAt) return false;
  if (task.executionStatus !== 'stopped') return false;
  return lastStop(task)?.by === DEPLOY_PAUSE_ACTOR;
}

/**
 * Pause `env` for a deploy: gate new work, then stop every running task.
 * Repeating it (a retried hook, a rollback's pre hook) extends the pause and
 * keeps the tasks an earlier call stopped.
 */
export async function pauseForDeploy(
  mgr: AgentManager,
  opts: { environment?: string; ttlSeconds?: number; reason?: string | null } = {}
): Promise<PauseResult> {
  const env = opts.environment || getCurrentEnvironment();
  const previous = await getDeployPause(env, { fresh: true });
  const now = Date.now();
  const state: DeployPauseState = {
    environment: env,
    pausedAt:
      isPauseActive(previous, now) && previous ? previous.pausedAt : new Date(now).toISOString(),
    expiresAt: new Date(now + clampTtlSeconds(opts.ttlSeconds) * 1000).toISOString(),
    reason: opts.reason ?? previous?.reason ?? null,
    // An expired, never-resumed pause still owns its stopped tasks.
    taskIds: previous?.taskIds ?? [],
  };
  // Gate first: a run starting while we stop the others would slip through.
  await writeState(env, state);

  const stopped: string[] = [];
  for (const task of await getRunningTasksForEnvironment(env)) {
    if (task.executionStatus === 'stopped') continue;
    try {
      await stopTaskExecution(mgr, task, DEPLOY_PAUSE_ACTOR);
      stopped.push(task.id);
    } catch (err) {
      console.error(`[DeployPause] could not stop task ${task.id}:`, errorMessage(err));
    }
  }
  state.taskIds = [...new Set([...state.taskIds, ...stopped])];
  await writeState(env, state);
  console.log(
    `⏸️  [DeployPause] env="${env}" paused until ${state.expiresAt} — stopped ${stopped.length} running task(s)`
  );
  return { state, stopped };
}

/** End the pause of `env` and restart the tasks it stopped. */
export async function resumeAfterDeploy(
  mgr: AgentManager,
  opts: { environment?: string; by?: string } = {}
): Promise<ResumeResult> {
  const env = opts.environment || getCurrentEnvironment();
  const state = await getDeployPause(env, { fresh: true });
  // Open the gate first so the resumed tasks are picked up on the next tick.
  await writeState(env, null);
  const resumed: string[] = [];
  const skipped: string[] = [];
  for (const id of state?.taskIds ?? []) {
    try {
      const task = await getTaskById(id);
      if (!isStoppedByDeployPause(task)) {
        skipped.push(id);
        continue;
      }
      await resumeStoppedTask(mgr, task, opts.by || DEPLOY_PAUSE_ACTOR);
      resumed.push(id);
    } catch (err) {
      console.error(`[DeployPause] could not resume task ${id}:`, errorMessage(err));
      skipped.push(id);
    }
  }
  if (state) {
    console.log(
      `▶️  [DeployPause] env="${env}" resumed — restarted ${resumed.length} task(s), left ${skipped.length} alone`
    );
  }
  return { wasPaused: !!state, resumed, skipped };
}

/**
 * Called by the task loop: resume a pause whose deadline passed (the deploy
 * never ran its post hook). Returns whether it resumed one.
 */
export async function expireDeployPauseIfDue(
  mgr: AgentManager,
  env: string = getCurrentEnvironment()
): Promise<boolean> {
  const state = await getDeployPause(env);
  if (!state || isPauseActive(state)) return false;
  console.warn(
    `⚠️  [DeployPause] env="${env}" pause expired at ${state.expiresAt} without a resume — resuming now`
  );
  await resumeAfterDeploy(mgr, { environment: env, by: `${DEPLOY_PAUSE_ACTOR}-expired` });
  return true;
}

/**
 * Paused tasks whose run has not wound down yet in this process (the Stop
 * interrupts the CLI, which may take a few seconds to drain) — what the pre
 * hook waits on before the deploy replaces the containers.
 */
export function stillRunningPausedTasks(state: DeployPauseState | null): string[] {
  return (state?.taskIds ?? []).filter(id => isTaskRunning(id));
}
