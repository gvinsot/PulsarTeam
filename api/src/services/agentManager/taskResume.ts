// ─── The steps of one task resume ───────────────────────────────────────────
//
// `_resumeActiveTask` (tasks.ts) reserves the executor, then runs:
//
//   claimTask → placeExecutor → executeRun
//
// executeRun prepares the workspace, sends the prompt and waits for the verdict
// (startRun), records a failure or a Stop (recordRunFailure), and always closes
// the run (closeRun). What the steps share lives in ResumeRun.
import { saveAgent, updateTaskFields } from '../database.js';
import type { Task } from '../database/tasks.js';
import { errorMessage } from '../../lib/errors.js';
import { taskContentForPrompt } from '../../lib/taskTrust.js';
import { ensureAgentWorkspace, resolveAgentGitCredentials } from '../execution/agentWorkspace.js';
import { deliverTaskAttachments } from '../execution/taskAttachmentDelivery.js';
import { placeTaskRunner } from '../execution/taskPlacement.js';
import { projectRulesSection } from '../projectRules.js';
import { isCliRunner, SELF_COMPLETING_RUNNERS } from '../runners.js';
import { enterRunProfileForTask } from '../security/externalRunProfile.js';
import { clearTaskErrorForRun, emitTaskUpdated, persistTaskError } from '../taskMutations.js';
import { normalizeSecondaryRepos } from '../taskRepos.js';
import { isUserStopError } from '../workflow/index.js';
import { claimRun, type ClaimResult } from '../workflow/runClaims.js';
import { noteCliActivity } from './cliActivity.js';
import { waitForProjectSwitch } from './crud.js';
import type { AgentManager } from './index.js';
import { bindAgentRunner } from './runnerBinding.js';
import { clearStaleTaskPlan, taskPlanReminder } from './taskPlan.js';
import {
  clearTaskSignal,
  getTaskSignal,
  setAwaitingCompletion,
  setTaskSignal,
} from './taskSignals.js';
import { killTaskBackgroundCommands } from './tools/backgroundCleanup.js';
import { finishTaskCommitRun, getTaskCommitRun, startTaskCommitRun } from './tools/gitReconcile.js';
import type { LiveAgent } from './types.js';

/** What the steps of one resume share. */
export interface ResumeRun {
  readonly manager: AgentManager;
  readonly task: Task;
  /** Agent the task was resumed for: its owner, null for a board-level task. */
  readonly agentId: string | null;
  readonly executor: LiveAgent;
  readonly executorId: string;
  /** CLI runners always resume through their interactive PTY (not headless
   * sendMessage), regardless of the transient agent.status. */
  readonly terminalDriven: boolean;
  /** A task the loop resumes was started earlier and stays "started" after this
   * run (the loop keeps nudging it until it leaves the column); an explicit run
   * of a never-started task leaves no start stamp behind. */
  keepStartedAt: boolean;
  /** Where this run starts in the executor's conversation history. */
  startMsgIdx: number;
  executionStartedAt: string;
  commitRunStarted: boolean;
  /** Prompt pasted into a CLI runner's terminal. Kept so BOTH the success and
   * the error path can hand it to _saveExecutionLog — a terminal-driven run
   * leaves no conversation history, so this is the only record of what the
   * agent was asked. */
  injectedPrompt: string | null;
}

/** Claim the task in the database; null when this resume must not run now.
 * `explicit` is a run someone asked for, as opposed to the task loop's. */
export async function claimTask(
  { manager, task, executor, executorId, terminalDriven }: ResumeRun,
  explicit: boolean
): Promise<Extract<ClaimResult, { ok: true }> | null> {
  // Never paste a task into a CLI that is still busy — after an API restart
  // its previous turn may still be running in the runner's PTY, and the
  // runner pastes anyway once its readiness wait times out.
  if (terminalDriven && !(await manager._isCliQuiet(executorId))) {
    console.log(
      `⏸️ [TaskLoop] "${executor.name}"'s terminal is still active — not resuming task ${task.id} yet`
    );
    // Busy until its CLI goes quiet: nothing else is pasted into it meanwhile.
    noteCliActivity(manager, executorId, 'CLI still active');
    return null;
  }
  // The durable claim: makes the run visible (spinner, Stop, the move/delete
  // guards, update_task's current-task resolution) and exclusive across the
  // stacks and replicas sharing the database — and only while the task is
  // still in the column this resume was decided for.
  const claim = await claimRun(task.id, executorId, 'resume', {
    expectStatus: task.status,
    onLost: () => setTaskSignal(task.id, 'stopped', true),
  });
  if (!claim.ok) {
    if (explicit) {
      console.warn(
        `⚠️ [Resume] explicit run of task ${task.id} declined (${claim.reason}) — nothing was started`
      );
    }
    return null;
  }
  return claim;
}

/** Put the executor on its node and in its security profile. False when the
 * placement failed — the error is then recorded on the task. */
export async function placeExecutor(run: ResumeRun, claimedTask: Task): Promise<boolean> {
  const { manager, task, executor } = run;
  // Confine (or release) the executor BEFORE anything below reads its history
  // or sends it the task — see security/externalRunProfile.ts.
  try {
    await placeTaskRunner(manager, executor, claimedTask);
  } catch (err) {
    run.keepStartedAt = false;
    await persistTaskError(manager, task.id, errorMessage(err), {
      by: executor.name,
      agentName: executor.name,
    });
    return false;
  }
  await enterRunProfileForTask(manager, executor, task);
  return true;
}

/** Execute the claimed task, from the workspace to the closing of the run. */
export async function executeRun(run: ResumeRun, claimedTask: Task): Promise<void> {
  const { manager, task, executor, executorId } = run;
  manager._emit('agent:stream:start', { agentId: executorId });
  run.startMsgIdx = executor.conversationHistory.length;
  run.executionStartedAt = new Date().toISOString();
  // Ensure startedAt is set for managesContext history scoping
  if (!task.startedAt) {
    task.startedAt = claimedTask.startedAt || run.executionStartedAt;
  }
  try {
    await startRun(run);
  } catch (err) {
    await recordRunFailure(run, err as Error);
  } finally {
    await closeRun(run);
  }
}

async function startRun(run: ResumeRun): Promise<void> {
  const { manager, task, executorId } = run;
  await prepareWorkspace(run);
  await resetRunState(run);
  const messageToSend = await buildResumeMessage(run);

  // Snapshot the repo HEAD(s) before the run: the wait-loop sweep and the
  // finally reconcile below link every commit the executor makes — the only
  // detection that works for CLI runners, whose git activity happens
  // silently inside their PTY.
  await startTaskCommitRun(manager, executorId, task, run.executionStartedAt);
  run.commitRunStarted = true;

  // A Stop received during workspace preparation cancels prompt injection.
  if (getTaskSignal(task.id, 'stopped')) {
    run.keepStartedAt = false;
    return;
  }
  await sendResumeMessage(run, messageToSend);
  const waitResult = await awaitRunVerdict(run);
  // Save execution log AFTER wait completes — captures the full conversation
  // including retries, reminders, and tool calls.
  saveRunLog(run, waitResult !== 'timeout');
}

/** Bring the executor's container to the task's repositories and files. */
async function prepareWorkspace({ manager, task, executor }: ResumeRun): Promise<void> {
  await waitForProjectSwitch(executor);
  // Repo selection drives the executor's project context. The task carries
  // a `repoFullName` (hydrated from board_repos via the JOIN); if it
  // differs from the executor's current repo we switch sandbox + history.
  // Secondary repos are cloned alongside the primary. Hand the keep-set to
  // the execution layer first so every subsequent ensure (even primary-only
  // ones) preserves them; then re-ensure when the primary changed OR there
  // are secondaries to (re)clone.
  const taskRepo = task.repoFullName || null;
  const secondaryRepos = normalizeSecondaryRepos(task.secondaryRepos, taskRepo);
  // Runs on EVERY execution, including when the executor is already recorded
  // as being on the task's repo: `executor.project` is API-side state that
  // outlives the runner container, so that case is exactly the one where a
  // recycled runner has no clone and no ~/.git-credentials, and every push
  // fails with "could not read Username". The ensure is idempotent and
  // TTL-debounced — see services/execution/agentWorkspace.ts.
  if (manager.executionManager) {
    try {
      // Provision the same container that will receive the task prompt.
      // Without binding first, a fresh API process defaults to sandbox.
      await bindAgentRunner(manager, executor);
      const gitCreds = await resolveAgentGitCredentials(executor);
      const { switched } = await ensureAgentWorkspace(manager.executionManager, executor, {
        repo: taskRepo,
        repoHtmlUrl: task.repoHtmlUrl,
        secondaryRepos,
        gitCredentials: gitCreds,
      });
      if (switched) {
        console.log(
          `🔄 [TaskLoop] Switching "${executor.name}" from "${executor.project || '(none)'}" to repo "${taskRepo}" for resume`
        );
        manager._switchProjectContext?.(executor, executor.project, taskRepo);
        executor.projectChangedAt = new Date().toISOString();
      }
      // Same container as the prompt: copy the task's files next to it.
      task.materializedAttachments = await deliverTaskAttachments(
        manager.executionManager,
        executor.id,
        task.id
      );
    } catch (switchErr: any) {
      console.error(
        `🔄 [TaskLoop] Execution env switch failed for "${executor.name}": ${switchErr.message}`
      );
      throw switchErr;
    }
  }
  if (taskRepo) {
    executor.project = taskRepo;
    await saveAgent(executor);
    manager._emit('agent:updated', manager._sanitize(executor));
  }
}

/** Drop what a previous run left behind: task error, signals, stale plan. */
async function resetRunState(run: ResumeRun): Promise<void> {
  const { manager, task, executor, executorId } = run;
  await clearTaskErrorForRun(manager, task);
  clearTaskSignal(task.id, 'completed');
  clearTaskSignal(task.id, 'comment');

  run.startMsgIdx = executor.conversationHistory.length;
  run.executionStartedAt = new Date().toISOString();

  // A plan written for another task (or in chat) is not this task's plan.
  // The prompt already hides it (keyed by task id); dropping it also
  // clears it from the UI. Re-running the SAME task keeps its plan.
  if (clearStaleTaskPlan(executor, task.id)) {
    await saveAgent(executor);
    manager._emit('agent:plan', {
      agentId: executorId,
      taskId: task.id,
      items: [],
      updatedAt: null,
    });
  }
}

/** The full task, or a nudge when the agent already has it in its history. */
async function buildResumeMessage({ task, executor }: ResumeRun): Promise<string> {
  // Check if the agent already started working on this task (has the task
  // text in its conversation history).  If so, send a continuation nudge
  // instead of the original message, which would cause a full reasoning reset.
  const taskPrefix = task.text.slice(0, 80);
  // API history can survive a repo switch while the interactive CLI has
  // restarted. Always send the complete task to CLI runners.
  const alreadySent =
    !isCliRunner(executor) &&
    executor.conversationHistory.some(
      msg =>
        msg.role === 'user' && typeof msg.content === 'string' && msg.content.includes(taskPrefix)
    );
  return alreadySent
    ? `[SYSTEM REMINDER] You have an active task that needs to be completed:\n${taskContentForPrompt(task, 300)}${taskPlanReminder(executor, task.id)}\n\nContinue where you left off. When you are done, use the native update_task tool with the task ID, final column, and summary to complete it.`
    : `Task ID: ${task.id}\n\n${taskContentForPrompt(task)}${await projectRulesSection(task)}`;
}

async function sendResumeMessage(run: ResumeRun, messageToSend: string): Promise<void> {
  const { manager, task, executor, executorId, terminalDriven } = run;
  const streamCallback = (chunk: any) => {
    manager._emit('agent:stream:chunk', { agentId: executorId, chunk });
    manager._emit('agent:thinking', {
      agentId: executorId,
      thinking: executor.currentThinking || '',
    });
  };

  // From here the agent's completion signal (update_task with a summary)
  // ends this wait — and only this wait (see setAwaitingCompletion).
  setAwaitingCompletion(task.id, true);
  if (terminalDriven) {
    run.injectedPrompt = messageToSend;
    await bindAgentRunner(manager, executor);
    await manager.executionManager.sendTerminalInput(executorId, messageToSend, {
      submit: true,
    });
  } else {
    await manager.sendMessage(executorId, messageToSend, streamCallback);
  }

  // CLI runners like opencode, openclaw, hermes, and codex manage their own
  // internal tool pipeline and exit when their work is done. For those
  // runners, process exit is enough to satisfy the task wait; otherwise the
  // loop would treat the idle runner as unfinished and keep reminding it.
  if (!terminalDriven && executor.runner && SELF_COMPLETING_RUNNERS.has(executor.runner)) {
    if (!getTaskSignal(task.id, 'completed') && !getTaskSignal(task.id, 'stopped')) {
      console.log(
        `✅ [TaskLoop] CLI runner "${executor.runner}" finished — auto-signaling task completion`
      );
      setTaskSignal(task.id, 'completed', true);
    }
  }
}

/** Wait until the task is done; a CLI failure is thrown. */
async function awaitRunVerdict(run: ResumeRun): Promise<string> {
  const { manager, task, agentId, executor, executorId, terminalDriven } = run;
  const waitResult = await manager._waitForExecutionComplete(
    agentId,
    task.id,
    executorId,
    executor.name,
    task.text,
    {
      terminalDriven,
      gitBaselineHead: getTaskCommitRun(manager, executorId)?.baselineHead ?? null,
    }
  );
  if (waitResult === 'stopped' || waitResult === 'moved' || waitResult === 'deleted') {
    run.keepStartedAt = false;
  }

  // A detected CLI auth failure (or other hard error) must fail the task
  // rather than silently complete. Throw so recordRunFailure runs the
  // standard error path (markTaskError + error report + execution log).
  if (waitResult === 'error') {
    const authError = manager._consumeTaskAuthError(task.id);
    throw new Error(authError || 'CLI execution ended in error');
  }
  return waitResult;
}

function saveRunLog(run: ResumeRun, success: boolean): void {
  run.manager._saveExecutionLog(
    run.agentId,
    run.task.id,
    run.executorId,
    run.startMsgIdx,
    run.executionStartedAt,
    success,
    undefined,
    { prompt: run.injectedPrompt }
  );
}

/** Mark the task stopped (user Stop) or failed, and report the failure. */
async function recordRunFailure(run: ResumeRun, err: Error): Promise<void> {
  const { manager, task, executor, executorId } = run;
  const isUserStop = isUserStopError(err);
  run.keepStartedAt = false;
  console.error(`🔄 [TaskLoop] Error resuming task for ${executor.name}:`, err.message);
  manager._emit('agent:stream:error', { agentId: executorId, error: err.message });

  // Save execution log for the error case — captures whatever conversation happened before the error
  saveRunLog(run, false);

  const errorTimestamp = new Date().toISOString();

  if (isUserStop) {
    // User manually stopped — mark as stopped, keep in current column.
    // Targeted write: a full save of a re-read snapshot reverted whatever
    // landed in between (the claim release, a linked commit).
    const stoppedTask = await updateTaskFields(task.id, {
      executionStatus: 'stopped',
      historyAppend: [{ status: task.status, at: errorTimestamp, by: 'user', type: 'stopped' }],
    });
    setTaskSignal(task.id, 'stopped', true);
    if (stoppedTask) emitTaskUpdated(manager, { ...stoppedTask }, { emitAgent: false });
  } else {
    // Real error — keep task in its originating column via errorFromStatus.
    // persistTaskError (markTaskError) guards against the disappearance bug
    // (errorFromStatus clobbered to 'error', or set to a deleted column).
    await persistTaskError(manager, task.id, err.message, {
      by: executor.name,
      agentName: executor.name,
    });
    manager._emit('agent:error:report', {
      agentId: executorId,
      agentName: executor.name,
      project: executor.project || null,
      description: `[System Error] Task "${task.text?.slice(0, 100)}" failed: ${err.message}`,
      timestamp: errorTimestamp,
      isSystemError: true,
      taskId: task.id,
    });
  }
  if (executor.status === 'error') {
    manager.setStatus(executorId, 'idle', 'Auto-recovered after resume error');
  }
}

async function closeRun(run: ResumeRun): Promise<void> {
  const { manager, task, executor, executorId } = run;
  setAwaitingCompletion(task.id, false);
  // End-of-run commit/push reconcile — mirrors executeRunAgent's finally.
  // Runs after the CLI went quiet (_waitForExecutionComplete drains it), so
  // the run's last commits land on THIS task, not on the next one the agent
  // gets. Idempotent.
  if (run.commitRunStarted)
    await finishTaskCommitRun(manager, executorId, task.id, 'ResumeEndReconcile');
  await killTaskBackgroundCommands(manager, executorId, 'ResumeEnd');
  manager._emit('agent:stream:end', { agentId: executorId });
  manager._emit('agent:updated', manager._sanitize(executor));
}
