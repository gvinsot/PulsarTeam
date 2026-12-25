// ─── Per-tool handlers for _processToolCalls ─────────────────────────────────
// One handler per tool, registered in HANDLERS. The dispatch loop (see tools.ts)
// calls `const h = HANDLERS[call.tool]; if (h) { const r = await h(ctx); if (r)
// results.push(r); continue; }` before falling through to the generic
// executeTool path. A handler returns the result object to push, or null to push
// nothing (used by the in-response dedup early-outs).
//
// This is a pure copy-move of the former inline if-chain — result envelopes,
// logging, side effects, and ordering are preserved verbatim. `ctx.mgr` is the
// AgentManager instance (handlers do not rely on `this`).

import {
  saveAgent,
  searchAgentSkills,
  getAgentSkillById,
  saveAgentSkill,
  deleteAgentSkillFromDb,
  getAllBoards,
  getBoardById,
  getTasksByStatusAndBoards,
  updateTaskFields,
  getTasksByAgent,
  getTaskByIdPrefix,
  appendTaskComment,
} from '../../database.js';
import { errorMessage } from '../../../lib/errors.js';
import { getWorkflowForBoard } from '../../configManager.js';
import { applyTaskUpdate } from '../../swarmApiMcp.js';
import { checkToolHooks } from '../../toolHooks.js';
import { getAgentBoardScope, agentsVisibleTo } from '../../../lib/agentScope.js';
import { findBuiltinMcpServer } from '../../mcpManager.js';
import { v4 as uuidv4 } from 'uuid';
import { isExternalTask, listingTaskText } from '../../../lib/taskTrust.js';
import {
  recordTaskComment,
  type TaskComment,
  type TaskCommentAuthorType,
} from '../../../lib/taskComments.js';
import {
  normalizeTodoItems,
  resolveExecutingTaskId,
  setTaskPlan,
  taskPlanProgress,
} from '../taskPlan.js';
import { renderTaskPlan } from '../promptSections.js';
import { gateDeferredSkill, loadSkill, mcpAccess } from '../skillLoading.js';
import { checkTerminalUpdate } from '../completionGuard.js';
import { mcpToolTarget, toolProgress } from './progress.js';

export interface HandlerCtx {
  mgr: any;
  agent: any;
  agentId: string;
  call: any;
  streamCallback: any;
  dedup: Record<string, boolean>;
  depth: number;
  /** nativeToolTrace of the turn in progress (earlier rounds of this sendMessage). */
  inFlightTrace?: unknown[];
  /** Results of the earlier calls of the current batch. */
  batchResults?: unknown[];
}

export type ToolHandler = (ctx: HandlerCtx) => Promise<any | null>;

/** Append an agent's note to a task's COMMENT thread (never to the
 * description). Thin alias of lib/taskComments recordTaskComment kept for the
 * agent-runtime call sites; the caller persists the returned comment. */
export function appendTaskNote(
  task: any,
  agentName: string,
  note: string,
  stampUpdatedAt: boolean,
  opts: { authorId?: string | null; authorType?: TaskCommentAuthorType } = {}
): TaskComment | null {
  return recordTaskComment(task, {
    author: agentName,
    authorType: opts.authorType || 'agent',
    authorId: opts.authorId ?? null,
    text: note,
    stampUpdatedAt,
  });
}

/** Resolve board ids → display names for a set of tasks. `swallowErrors`
 * mirrors the per-call difference: list_my_tasks try/catches per board (falling
 * back to the id), list_tasks lets a getBoardById throw bubble to its outer
 * catch. */
async function resolveBoardNames(
  tasks: any[],
  swallowErrors: boolean
): Promise<Record<string, string>> {
  const boardNames: Record<string, string> = {};
  for (const t of tasks as any[]) {
    const bid = (t as any).boardId;
    if (bid && !boardNames[bid]) {
      if (swallowErrors) {
        try {
          const board = await getBoardById(bid);
          boardNames[bid] = board?.name || bid;
        } catch {
          boardNames[bid] = bid;
        }
      } else {
        const board = await getBoardById(bid);
        boardNames[bid] = board?.name || bid;
      }
    }
  }
  return boardNames;
}

// ── report_error() ──
const handleReportError: ToolHandler = async ({ mgr, agent, agentId, call, streamCallback }) => {
  const errorDescription = call.args[0] || 'Unknown error';
  console.log(`🚨 [Error Report] Agent "${agent.name}" reports: ${errorDescription.slice(0, 200)}`);
  mgr._emit('agent:error:report', {
    agentId,
    agentName: agent.name,
    project: agent.project || null,
    description: errorDescription,
    timestamp: new Date().toISOString(),
  });
  if (streamCallback) {
    streamCallback(`\n\n🚨 **Error reported by ${agent.name}:** ${errorDescription}\n`);
  }
  return {
    tool: 'report_error',
    args: call.args,
    success: true,
    result: `Error reported: ${errorDescription}`,
    isErrorReport: true,
  };
};

/** Persist the forced-closure warning as a task comment when the update_task
 *  carries no comment of its own (status-only move). */
async function recordGuardNote(
  task: { id: string; history?: unknown[] },
  agent: { name: string },
  agentId: string,
  note: string
) {
  const historyBefore = (task.history || []).length;
  const added = appendTaskNote(task, agent.name, note, false, { authorId: agentId });
  if (!added) return;
  try {
    await appendTaskComment(task.id, added);
    await updateTaskFields(task.id, { historyAppend: (task.history || []).slice(historyBefore) });
  } catch (err: unknown) {
    console.warn(`⚠️ [UpdateTask] Failed to persist completion-check note: ${errorMessage(err)}`);
  }
}

// ── update_task ──
// The task tool: change status AND/OR record completion. Args are
// (taskId, status?, comment?, commits?). Passing a comment (or commits) appends
// the summary, links commits, and fires the execute-mode completion signal. A
// status move to a non-active column finishes workflow waits, so the common
// A native update_task call moves the task to its next column and records the summary.
const handleUpdateTask: ToolHandler = async ({
  mgr,
  agent,
  agentId,
  call,
  inFlightTrace,
  batchResults,
}) => {
  const [taskId, rawStatus] = call.args;
  let [, , comment] = call.args;
  const commits = call.args[3];
  // Resolve DB-first (by id or unique prefix), regardless of owner.
  const found = await mgr._resolveTaskRef(taskId);
  const task: any = found?.task || null;
  const taskAgentId: string | null = found?.agentId ?? null;

  // Board-level task (no owner) → delegate to applyTaskUpdate, which owns the
  // board-level DB update path (setTaskStatus requires an owner agent). This is
  // also the graceful handler when the task can't be resolved at all.
  if (!task || !taskAgentId) {
    const wantsStatusArg = Boolean(rawStatus && String(rawStatus).trim());
    const r = await applyTaskUpdate(mgr, {
      agent_id: agentId,
      task_id: taskId,
      status: wantsStatusArg ? rawStatus : undefined,
      comment: comment || undefined,
      commits: commits || undefined,
    });
    if (r.ok) {
      const parts = [
        wantsStatusArg ? `moved to ${r.task?.status ?? rawStatus}` : null,
        comment || commits ? 'marked finished' : null,
      ].filter(Boolean);
      return {
        tool: 'update_task',
        args: call.args,
        success: true,
        result: `Task "${String(r.task?.text ?? taskId).slice(0, 60)}" ${parts.join(' and ') || 'updated'}`,
        isTerminal: Boolean(r.completed) || wantsStatusArg || undefined,
      };
    }
    // applyTaskUpdate couldn't find/handle it either → a real not-found.
    const partial = await getTaskByIdPrefix(String(taskId).slice(0, 8));
    const hint = partial
      ? ` Maybe you meant ${partial.id.slice(0, 8)} which is currently "${partial.status}"?`
      : '';
    return {
      tool: 'update_task',
      args: call.args,
      success: false,
      error: r.error || `Task not found: ${taskId}.${hint}`,
    };
  }

  const hasStatus = Boolean(rawStatus && String(rawStatus).trim());
  const hasCompletion = Boolean(
    (comment && String(comment).trim()) || (commits && String(commits).trim())
  );
  if (!hasStatus && !hasCompletion) {
    return {
      tool: 'update_task',
      args: call.args,
      success: false,
      error: 'Provide a status and/or a comment.',
    };
  }

  // Validate status against the board workflow. Agents must move tasks
  // only to columns that exist in the board — otherwise the task lands
  // in an invisible/unreachable state. Case-insensitive match is used
  // so "Resolution" still resolves to "resolution". Strict: if we can't
  // confirm the status is a valid column we reject.
  let newStatus = rawStatus;
  let isFinalColumn = false;
  if (hasStatus) {
    if (!task.boardId) {
      return {
        tool: 'update_task',
        args: call.args,
        success: false,
        error: `Cannot update status: task ${task.id} is not bound to a board.`,
      };
    }
    let wf: any;
    try {
      wf = await getWorkflowForBoard(task.boardId);
    } catch (err: any) {
      return {
        tool: 'update_task',
        args: call.args,
        success: false,
        error: `Cannot validate status: failed to load workflow for board ${task.boardId} (${err?.message || 'unknown error'}).`,
      };
    }
    if (!wf?.columns?.length) {
      return {
        tool: 'update_task',
        args: call.args,
        success: false,
        error: `Cannot update status: board ${task.boardId} has no workflow columns configured.`,
      };
    }
    const match = wf.columns.find(
      (c: any) => c.id.toLowerCase() === String(rawStatus).toLowerCase()
    );
    if (!match) {
      const validIds = wf.columns.map((c: any) => c.id).join(', ');
      return {
        tool: 'update_task',
        args: call.args,
        success: false,
        error: `Invalid status "${rawStatus}" for this task's board. Valid columns: ${validIds}.`,
      };
    }
    if (match.id !== rawStatus) {
      console.log(`[UpdateTask] Normalizing status "${rawStatus}" → "${match.id}"`);
    }
    newStatus = match.id;
    isFinalColumn = wf.columns[wf.columns.length - 1].id === match.id;
  }

  // Completion pre-check (completionGuard.ts, ADR Lot 4 §12): a terminal call
  // of an agent with a project is warned once about uncommitted/unpushed work
  // or a failed last test; the same call again closes and records the warning.
  const willBeTerminal =
    hasCompletion || (hasStatus && (Boolean(task.actionRunningMode) || isFinalColumn));
  if (willBeTerminal) {
    const decision = await checkTerminalUpdate({
      mgr,
      agent,
      agentId,
      task,
      status: hasStatus ? String(newStatus) : '',
      inFlightTrace,
      batchResults,
    });
    if (decision.action === 'warn') {
      console.log(`🧪 [UpdateTask] Completion check warned "${agent.name}" on task ${task.id}`);
      return { tool: 'update_task', args: call.args, success: false, error: decision.warning };
    }
    if (decision.action === 'force') {
      console.log(`🧪 [UpdateTask] "${agent.name}" forced closure of task ${task.id}`);
      if (hasCompletion) {
        comment = `${String(comment || '').trim()}\n\n${decision.note}`.trim();
      } else {
        await recordGuardNote(task, agent, agentId, decision.note);
      }
    }
  }

  // Completion bookkeeping FIRST (while the task is still active): append the
  // summary, link commits, and fire the execute-mode completion signal. In
  // decide/refine mode it only appends the summary; the status move below
  // advances the workflow.
  let completed = false;
  if (hasCompletion) {
    // Attribute the summary to the agent that called update_task (ctx.agentId,
    // the actor) — NOT taskAgentId, which is the task's OWNER and would make the
    // comment show the owner's name instead of the mover's.
    const outcome = await mgr.recordTaskCompletion(agentId, {
      comment: comment || '',
      explicitTaskId: task.id,
      commitsArg: (commits || '').trim(),
    });
    completed = Boolean(outcome?.isTerminal);
  }

  // Status move.
  let moved = false;
  if (hasStatus) {
    const updated = await mgr.setTaskStatus(taskAgentId, task.id, newStatus, {
      skipAutoRefine: false,
      by: agent.name,
    });
    moved = Boolean(updated);
    if (!moved && !hasCompletion) {
      return {
        tool: 'update_task',
        args: call.args,
        success: false,
        error: `Cannot move task to "${newStatus}" (blocked by guard or same status).`,
      };
    }
  }
  console.log(
    `📋 [Task] Agent "${agent.name}" updated task "${task.text.slice(0, 50)}"${hasStatus ? ` → ${newStatus}` : ''}${hasCompletion ? ' (finished)' : ''}`
  );

  // Stop the chat loop when the task is done: inside a workflow action mode
  // (decide, refine, …) any status change is terminal; a recorded completion is
  // terminal in any mode.
  const isWorkflowMode = Boolean(task.actionRunningMode);
  const isTerminal = (isWorkflowMode && hasStatus) || completed;
  const parts = [
    hasStatus && moved ? `moved to ${newStatus}` : null,
    hasCompletion ? 'marked finished' : null,
  ].filter(Boolean);
  return {
    tool: 'update_task',
    args: call.args,
    success: true,
    result: `Task "${task.text.slice(0, 60)}" ${parts.join(' and ') || 'updated'}`,
    isTerminal: isTerminal || undefined,
  };
};

// ── move_task_to_board() ──
const handleMoveTaskToBoard: ToolHandler = async ({ mgr, agent, call }) => {
  const [taskId, targetBoardId] = call.args;
  if (!taskId || !targetBoardId) {
    return {
      tool: 'move_task_to_board',
      args: call.args,
      success: false,
      error: 'Both taskId and boardId are required. Use: move_task_to_board(taskId, boardId)',
    };
  }
  // Resolve the task DB-first so board-level tasks (agent_id = NULL, never in
  // the in-memory store) are addressable too. taskAgentId is the task's real
  // owner (null for board-level) — do NOT default to the calling agent, or a
  // board move would silently claim ownership of an unassigned task.
  const moveFound = await mgr._resolveTaskRef(taskId);
  const task: any = moveFound?.task || null;
  const taskAgentId: string | null = moveFound?.agentId ?? null;
  if (!task) {
    return {
      tool: 'move_task_to_board',
      args: call.args,
      success: false,
      error: `Task not found: ${taskId}`,
    };
  }
  // Verify target board exists
  const targetBoard = await getBoardById(targetBoardId);
  if (!targetBoard) {
    return {
      tool: 'move_task_to_board',
      args: call.args,
      success: false,
      error: `Board not found: ${targetBoardId}`,
    };
  }
  const oldBoardId = task.boardId;
  const oldStatus = task.status;
  task.boardId = targetBoardId;
  // Check if current status exists in target board's workflow, otherwise reset to first column
  if (targetBoard.workflow?.columns) {
    const hasStatus = targetBoard.workflow.columns.some((c: any) => c.id === task.status);
    if (!hasStatus && targetBoard.workflow.columns.length > 0) {
      const firstCol = targetBoard.workflow.columns[0].id;
      console.log(
        `📋 [MoveBoard] Task status "${task.status}" not found in target board — resetting to "${firstCol}"`
      );
      task.status = firstCol;
    }
  }
  const statusChanged = task.status !== oldStatus;
  const previousAssignee = statusChanged ? task.assignee || null : null;
  if (previousAssignee) task.assignee = null;
  const historyEntry = {
    status: task.status,
    at: new Date().toISOString(),
    by: agent.name,
    type: 'board_move',
    oldBoardId,
    newBoardId: targetBoardId,
    ...(statusChanged ? { from: oldStatus } : {}),
    ...(previousAssignee ? { assignee: null, previousAssignee } : {}),
  };
  if (!task.history) task.history = [];
  task.history.push(historyEntry);
  // Targeted: the board/column/assignee this move changes, history appended — a
  // full save of the snapshot reverted concurrent writes (commits, the claim).
  const persisted = await updateTaskFields(task.id, {
    boardId: targetBoardId,
    ...(statusChanged
      ? {
          status: task.status,
          startedAt: null,
          executionStatus: null,
          pendingOnEnter: null,
          completedActionIdx: null,
          resumeTransitionIdx: null,
        }
      : {}),
    ...(previousAssignee ? { assignee: null } : {}),
    historyAppend: [historyEntry],
  });
  if (!persisted) {
    return {
      tool: 'move_task_to_board',
      args: call.args,
      success: false,
      error: 'Failed to persist board move',
    };
  }
  const ownerAgent = mgr.agents.get(taskAgentId);
  if (ownerAgent) {
    saveAgent(ownerAgent);
    mgr._emit('agent:updated', mgr._sanitize(ownerAgent));
  }
  const assigneeAgent = task.assignee ? mgr.agents.get(task.assignee) : null;
  mgr._emit('task:updated', {
    agentId: taskAgentId,
    task: {
      ...task,
      agentId: taskAgentId,
      assigneeName: assigneeAgent?.name || null,
      assigneeIcon: assigneeAgent?.icon || null,
    },
  });
  console.log(
    `📋 [MoveBoard] Agent "${agent.name}" moved task "${task.text.slice(0, 50)}" to board "${targetBoard.name}" (${targetBoardId})`
  );
  return {
    tool: 'move_task_to_board',
    args: call.args,
    success: true,
    result: `Task "${task.text.slice(0, 60)}" moved to board "${targetBoard.name}" (status: ${task.status})`,
  };
};

// ── delete_task() ──
const handleDeleteTask: ToolHandler = async ({ mgr, agent, call }) => {
  const taskId = (call.args[0] || '').trim();
  if (!taskId) {
    return {
      tool: 'delete_task',
      args: call.args,
      success: false,
      error: 'Task ID is required.',
    };
  }
  // Resolve DB-first so board-level tasks (agent_id = NULL) are deletable too.
  // deleteTask(null, id) already falls back to a DB soft-delete for those.
  const delFound = await mgr._resolveTaskRef(taskId);
  const task: any = delFound?.task || null;
  const taskAgentId: string | null = delFound?.agentId ?? null;
  if (!task) {
    return {
      tool: 'delete_task',
      args: call.args,
      success: false,
      error: `Task not found: ${taskId}`,
    };
  }
  const deleted = await mgr.deleteTask(taskAgentId, task.id);
  if (deleted) {
    console.log(
      `🗑️ [DeleteTask] Agent "${agent.name}" deleted task "${task.text.slice(0, 50)}" (${task.id})`
    );
    return {
      tool: 'delete_task',
      args: call.args,
      success: true,
      result: `Task "${task.text.slice(0, 60)}" (${task.id}) deleted successfully.`,
    };
  }
  return {
    tool: 'delete_task',
    args: call.args,
    success: false,
    error: `Failed to delete task: ${taskId}`,
  };
};

// ── list_boards() ──
const handleListBoards: ToolHandler = async ({ agent }) => {
  try {
    // Only the boards this agent's tenant owns (lib/agentScope.ts). getAllBoards
    // returns every board of every user, which is what an agent used to list.
    const scope = await getAgentBoardScope(agent);
    const boards = (await getAllBoards()).filter((b: any) => scope.has(b.id));
    if (boards.length === 0) {
      console.log(`📋 [ListBoards] Agent "${agent.name}" listed ${boards.length} board(s)`);
      return { tool: 'list_boards', args: [], success: true, result: 'No boards found.' };
    }
    const lines = boards.map((b: any) => {
      const cols = b.workflow?.columns?.map((c: any) => c.id).join(', ') || 'none';
      return `- **${b.name}** (${b.id})\n  Columns: ${cols}`;
    });
    console.log(`📋 [ListBoards] Agent "${agent.name}" listed ${boards.length} board(s)`);
    return {
      tool: 'list_boards',
      args: [],
      success: true,
      result: `Found ${boards.length} board(s):\n\n${lines.join('\n\n')}`,
    };
  } catch (err: any) {
    return { tool: 'list_boards', args: [], success: false, error: err.message };
  }
};

// ── list_tasks(status, boardId) ──
const handleListTasks: ToolHandler = async ({ agent, call }) => {
  const statusFilter = (call.args[0] || '').trim() || null;
  const boardFilter = (call.args[1] || '').trim() || null;
  try {
    // Validate that the requested board exists before querying. Without
    // this, an unknown boardId silently returns an empty list which
    // makes agent debugging painful.
    const scope = await getAgentBoardScope(agent);
    let resolvedBoard: any = null;
    if (boardFilter) {
      // A board outside the agent's tenant answers exactly like one that does
      // not exist — the agent learns nothing about the rest of the instance.
      resolvedBoard = scope.has(boardFilter) ? await getBoardById(boardFilter) : null;
      if (!resolvedBoard) {
        return {
          tool: 'list_tasks',
          args: call.args,
          success: false,
          error: `Board not found: ${boardFilter}. Use list_boards to discover valid board IDs.`,
        };
      }
      // When both board and status are provided, verify the status
      // exists in that board's workflow. (When only a status is
      // provided we accept it — the agent may be filtering tasks
      // across multiple boards.)
      if (statusFilter && resolvedBoard.workflow?.columns?.length) {
        const match = resolvedBoard.workflow.columns.find(
          (c: any) => c.id?.toLowerCase() === statusFilter.toLowerCase()
        );
        if (!match) {
          const validIds = resolvedBoard.workflow.columns.map((c: any) => c.id).join(', ');
          return {
            tool: 'list_tasks',
            args: call.args,
            success: false,
            error: `Invalid status "${statusFilter}" for board "${resolvedBoard.name || boardFilter}". Valid columns: ${validIds}.`,
          };
        }
      }
    }
    // Unfiltered means "every board I may see", never every board there is.
    const tasks = await getTasksByStatusAndBoards(
      statusFilter,
      boardFilter ? [boardFilter] : [...scope]
    );
    if (tasks.length === 0) {
      const filterDesc = [
        statusFilter ? `status="${statusFilter}"` : null,
        boardFilter ? `board="${boardFilter}"` : null,
      ]
        .filter(Boolean)
        .join(', ');
      console.log(
        `📋 [ListTasks] Agent "${agent.name}" listed tasks (status=${statusFilter || 'all'}, board=${boardFilter || 'all'}) — ${tasks.length} result(s)`
      );
      return {
        tool: 'list_tasks',
        args: call.args,
        success: true,
        result: `No tasks found${filterDesc ? ` matching ${filterDesc}` : ''}.`,
      };
    }
    // Group by board for clarity (no try/catch — a throw fails the whole call).
    const boardName = await resolveBoardNames(tasks as any[], false);
    const lines = (tasks as any[]).map((t: any) => {
      const board = t.boardId ? ` [Board: ${boardName[t.boardId] || t.boardId}]` : '';
      const assigneeInfo = t.assignee ? ` (assignee: ${t.assignee.slice(0, 8)})` : '';
      return `- [${t.status}] ${t.id.slice(0, 8)} — ${listingTaskText(t, 100)}${board}${assigneeInfo}`;
    });
    const filterDesc = [
      statusFilter ? `status="${statusFilter}"` : null,
      boardFilter ? `board="${boardFilter}"` : null,
    ]
      .filter(Boolean)
      .join(', ');
    console.log(
      `📋 [ListTasks] Agent "${agent.name}" listed tasks (status=${statusFilter || 'all'}, board=${boardFilter || 'all'}) — ${tasks.length} result(s)`
    );
    return {
      tool: 'list_tasks',
      args: call.args,
      success: true,
      result: `Found ${tasks.length} task(s)${filterDesc ? ` matching ${filterDesc}` : ''}:\n\n${lines.join('\n')}`,
    };
  } catch (err: any) {
    return { tool: 'list_tasks', args: call.args, success: false, error: err.message };
  }
};

// ── list_projects() ──
const handleListProjects: ToolHandler = async ({ mgr, agent }) => {
  const projects = await mgr._listAvailableProjects(await getAgentBoardScope(agent));
  if (projects.length === 0) {
    return { tool: 'list_projects', args: [], success: true, result: 'No projects found.' };
  }
  return {
    tool: 'list_projects',
    args: [],
    success: true,
    result: `Available projects:\n${projects.join('\n')}`,
  };
};

// ── list_my_tasks ──
const handleListMyTasks: ToolHandler = async ({ mgr, agent, agentId, dedup }) => {
  if (dedup.listMyTasksDone) {
    console.log(`[Dedup] Skipping duplicate list_my_tasks from "${agent.name}"`);
    // Native function calling requires a result per tool_call id. Returning
    // null leaves the caller to synthesize a failure, which reads to the model
    // as a broken tool — answer the duplicate instead of dropping it.
    return {
      tool: 'list_my_tasks',
      args: [],
      success: true,
      result: 'Already listed in this response — see the previous list_my_tasks result.',
    };
  }
  dedup.listMyTasksDone = true;
  // Cross-turn dedup: skip if called recently (within 60s) with unchanged task list
  const now = Date.now();
  const lastCall = agent._lastListMyTasks || 0;
  const tasks = await getTasksByAgent(agentId);
  const taskHash = JSON.stringify(tasks.map((t: any) => `${t.id}:${t.status}`));
  if (now - lastCall < 60000 && agent._lastListMyTasksHash === taskHash) {
    console.log(
      `[Dedup] Skipping list_my_tasks from "${agent.name}" — unchanged since ${Math.round((now - lastCall) / 1000)}s ago`
    );
    return {
      tool: 'list_my_tasks',
      args: [],
      success: true,
      result: '[Tasks unchanged since last check — focus on your current task]',
    };
  }
  agent._lastListMyTasks = now;
  agent._lastListMyTasksHash = taskHash;
  const header = `Agent: ${agent.name} | Project: ${agent.project || 'none'} | Status: ${agent.status}`;
  if (tasks.length === 0) {
    return {
      tool: 'list_my_tasks',
      args: [],
      success: true,
      result: `${header}\nNo tasks assigned.`,
    };
  }
  // Resolve board names for display (per-board try/catch falls back to the id).
  const boardNames = await resolveBoardNames(tasks, true);
  const lines = tasks.map((t: any) => {
    const icon =
      t.status === 'done'
        ? '[x]'
        : t.status === 'error'
          ? '[!]'
          : mgr._isActiveTaskStatus(t.status)
            ? '[~]'
            : '[ ]';
    const boardInfo = t.boardId ? ` [Board: ${boardNames[t.boardId] || t.boardId}]` : '';
    return `${icon} ${t.id} — ${listingTaskText(t)}${boardInfo}`;
  });
  return {
    tool: 'list_my_tasks',
    args: [],
    success: true,
    result: `${header}\n${lines.join('\n')}`,
  };
};

// ── check_status() ──
const handleCheckStatus: ToolHandler = async ({ mgr, agent, agentId, dedup }) => {
  if (dedup.checkStatusDone) {
    console.log(`[Dedup] Skipping duplicate check_status from "${agent.name}"`);
    return {
      tool: 'check_status',
      args: [],
      success: true,
      result: 'Already reported in this response — see the previous check_status result.',
    };
  }
  dedup.checkStatusDone = true;
  // Cross-turn dedup: skip if called recently (within 30s)
  const csNow = Date.now();
  if (csNow - (agent._lastCheckStatus || 0) < 30000) {
    console.log(
      `[Dedup] Skipping check_status from "${agent.name}" — called ${Math.round((csNow - agent._lastCheckStatus) / 1000)}s ago`
    );
    return {
      tool: 'check_status',
      args: [],
      success: true,
      result: '[Status unchanged — focus on your current task]',
    };
  }
  agent._lastCheckStatus = csNow;
  const { AgentManager } = await import('../index.js');
  const todoList = await getTasksByAgent(agentId);
  const waitingTasks = todoList.filter(
    (t: any) => !mgr._isActiveTaskStatus(t.status) && t.status !== 'done' && t.status !== 'error'
  ).length;
  const activeCount = todoList.filter((t: any) => mgr._isActiveTaskStatus(t.status)).length;
  const doneTasks = todoList.filter((t: any) => t.status === 'done').length;
  const errorTasks = todoList.filter((t: any) => t.status === 'error').length;
  const totalTasks = todoList.length;
  const msgCount = (agent.conversationHistory || []).length;
  const hasSandbox = mgr.executionManager ? mgr.executionManager.hasEnvironment(agent.id) : false;
  const currentActiveTask = todoList.find((t: any) => mgr._isActiveTaskStatus(t.status));
  const currentTaskInfo = agent.currentTask
    ? agent.currentTask.slice(0, 120)
    : currentActiveTask
      ? listingTaskText(currentActiveTask, 120)
      : 'none';
  const projectAssignedAt = agent.projectChangedAt
    ? new Date(agent.projectChangedAt).toLocaleString()
    : 'n/a';
  const projectDurationMs =
    agent.project && agent.projectChangedAt
      ? Date.now() - new Date(agent.projectChangedAt).getTime()
      : null;
  const projectDuration = AgentManager.formatDuration(projectDurationMs);
  const agentLlm = mgr.resolveLlmConfig(agent);

  const lines = [
    `Name: ${agent.name}`,
    `Status: ${agent.status}`,
    `Role: ${agent.role || 'worker'}`,
    `Project: ${agent.project || 'none'}${agent.project ? ` (assigned ${projectAssignedAt}, duration: ${projectDuration})` : ''}`,
    `Current task: ${currentTaskInfo}`,
    `Provider: ${agentLlm.provider || 'unknown'}/${agentLlm.model || 'unknown'}`,
    `Sandbox: ${hasSandbox ? 'running' : 'not running'}`,
    `Tasks: ${activeCount} active, ${waitingTasks} waiting, ${doneTasks} done, ${errorTasks} error / ${totalTasks} total`,
    `Messages: ${msgCount}`,
    `Last active: ${agent.metrics?.lastActiveAt || 'never'}`,
    `Errors: ${agent.metrics?.errors || 0}`,
  ];
  const activeTasks = todoList.filter((t: any) => t.status !== 'done');
  if (activeTasks.length > 0) {
    lines.push(`Active tasks:`);
    for (const t of activeTasks.slice(0, 10)) {
      const mark = mgr._isActiveTaskStatus(t.status) ? '~' : t.status === 'error' ? '!' : ' ';
      lines.push(
        `  [${mark}] ${listingTaskText(t, 100)}${!isExternalTask(t) && t.text.length > 100 ? '...' : ''}`
      );
    }
    if (activeTasks.length > 10) lines.push(`  ... and ${activeTasks.length - 10} more`);
  }

  console.log(
    `📊 [Check Status] Agent "${agent.name}": ${agent.status} | project=${agent.project || 'none'} | task=${currentTaskInfo}`
  );
  return { tool: 'check_status', args: [], success: true, result: lines.join('\n') };
};

const handleLoadSkill: ToolHandler = async ({ mgr, agent, agentId, call }) => {
  const id = call.args[0]?.trim();
  const response = { tool: 'load_skill', args: call.args };
  if (!id) {
    return {
      ...response,
      success: false,
      error: 'An available skill ID is required in lazy mode.',
    };
  }
  try {
    const result = await loadSkill(
      agent,
      agentId,
      id,
      mgr.skillManager,
      mgr.mcpManager,
      await resolveExecutingTaskId(agentId)
    );
    return { ...response, success: true, result };
  } catch (err) {
    return { ...response, success: false, error: errorMessage(err) };
  }
};

// ── search_skill ──
const handleSearchSkill: ToolHandler = async ({ agent, call }) => {
  const query = (call.args[0] || '').trim();
  if (!query) {
    return {
      tool: 'search_skill',
      args: call.args,
      success: false,
      error: 'Search query is required.',
    };
  }
  try {
    const skills = await searchAgentSkills(query);
    if (skills.length === 0) {
      console.log(
        `🔍 [Skill Search] Agent "${agent.name}" searched for "${query}" — ${skills.length} result(s)`
      );
      return {
        tool: 'search_skill',
        args: call.args,
        success: true,
        result: `No skills found matching "${query}".`,
      };
    }
    const lines = skills.map((s: any) => {
      const mcps =
        Array.isArray(s.mcpServerIds) && s.mcpServerIds.length > 0
          ? ` [MCPs: ${s.mcpServerIds.join(', ')}]`
          : '';
      return `- **${s.name}** (${s.id})\n  Category: ${s.category || 'general'}${mcps}\n  ${s.description || 'No description'}\n  Created by: ${s.createdBy || 'unknown'} | Updated: ${s.updatedAt || 'unknown'} | Used: ${s.useCount || 0} times`;
    });
    console.log(
      `🔍 [Skill Search] Agent "${agent.name}" searched for "${query}" — ${skills.length} result(s)`
    );
    return {
      tool: 'search_skill',
      args: call.args,
      success: true,
      result: `Found ${skills.length} skill(s) matching "${query}":\n\n${lines.join('\n\n')}`,
    };
  } catch (err: any) {
    return { tool: 'search_skill', args: call.args, success: false, error: err.message };
  }
};

// ── create_skill ──
const handleCreateSkill: ToolHandler = async ({ agent, agentId, call }) => {
  const skillName = (call.args[0] || '').trim();
  const dataArg = call.args[1] || '{}';
  if (!skillName) {
    return {
      tool: 'create_skill',
      args: call.args,
      success: false,
      error: 'Skill name is required.',
    };
  }
  try {
    let parsed: any = {};
    if (typeof dataArg === 'string') {
      try {
        parsed = JSON.parse(dataArg);
      } catch {
        // If not valid JSON, treat the entire second arg as instructions
        parsed = { instructions: dataArg };
      }
    }
    const skillId = `agent-skill-${uuidv4()}`;
    const nowStr = new Date().toISOString();
    const skill = {
      id: skillId,
      name: skillName,
      description: parsed.description || '',
      category: parsed.category || 'general',
      instructions: parsed.instructions || '',
      mcpServerIds: Array.isArray(parsed.mcpServerIds) ? parsed.mcpServerIds : [],
      createdBy: agent.name,
      createdByAgentId: agentId,
      useCount: 0,
      lastUsedAt: null,
      createdAt: nowStr,
      updatedAt: nowStr,
    };
    await saveAgentSkill(skill);
    console.log(
      `✨ [Skill Create] Agent "${agent.name}" created skill "${skillName}" (${skillId})`
    );
    return {
      tool: 'create_skill',
      args: call.args,
      success: true,
      result: `Skill created successfully:\n- ID: ${skillId}\n- Name: ${skillName}\n- Category: ${skill.category}\n- Description: ${skill.description || '(none)'}\n- MCPs: ${skill.mcpServerIds.length > 0 ? skill.mcpServerIds.join(', ') : 'none'}`,
    };
  } catch (err: any) {
    return { tool: 'create_skill', args: call.args, success: false, error: err.message };
  }
};

// ── update_skill ──
const handleUpdateSkill: ToolHandler = async ({ agent, call }) => {
  const skillId = (call.args[0] || '').trim();
  const dataArg = call.args[1] || '{}';
  if (!skillId) {
    return {
      tool: 'update_skill',
      args: call.args,
      success: false,
      error: 'Skill ID is required.',
    };
  }
  try {
    const existing = await getAgentSkillById(skillId);
    if (!existing) {
      return {
        tool: 'update_skill',
        args: call.args,
        success: false,
        error: `Skill not found: ${skillId}`,
      };
    }
    let parsed: any = {};
    if (typeof dataArg === 'string') {
      try {
        parsed = JSON.parse(dataArg);
      } catch {
        // If not valid JSON, treat the entire second arg as updated instructions
        parsed = { instructions: dataArg };
      }
    }
    const allowedFields = ['name', 'description', 'category', 'instructions', 'mcpServerIds'];
    for (const key of allowedFields) {
      if (parsed[key] !== undefined) {
        existing[key] = parsed[key];
      }
    }
    existing.updatedAt = new Date().toISOString();
    existing.lastUpdatedBy = agent.name;
    await saveAgentSkill(existing);
    console.log(
      `📝 [Skill Update] Agent "${agent.name}" updated skill "${existing.name}" (${skillId})`
    );
    return {
      tool: 'update_skill',
      args: call.args,
      success: true,
      result: `Skill "${(existing as any).name}" (${skillId}) updated successfully.\nUpdated fields: ${
        Object.keys(parsed)
          .filter(k => allowedFields.includes(k))
          .join(', ') || 'none'
      }`,
    };
  } catch (err: any) {
    return { tool: 'update_skill', args: call.args, success: false, error: err.message };
  }
};

// ── delete_skill ──
const handleDeleteSkill: ToolHandler = async ({ agent, call }) => {
  const skillId = (call.args[0] || '').trim();
  if (!skillId) {
    return {
      tool: 'delete_skill',
      args: call.args,
      success: false,
      error: 'Skill ID is required.',
    };
  }
  try {
    const existing = await getAgentSkillById(skillId);
    if (!existing) {
      return {
        tool: 'delete_skill',
        args: call.args,
        success: false,
        error: `Skill not found: ${skillId}`,
      };
    }
    await deleteAgentSkillFromDb(skillId);
    console.log(
      `🗑️ [Skill Delete] Agent "${agent.name}" deleted skill "${(existing as any).name}" (${skillId})`
    );
    return {
      tool: 'delete_skill',
      args: call.args,
      success: true,
      result: `Skill "${(existing as any).name}" (${skillId}) deleted successfully.`,
    };
  } catch (err: any) {
    return { tool: 'delete_skill', args: call.args, success: false, error: err.message };
  }
};

// ── ask_agent() ──
const handleAskAgent: ToolHandler = async ({ mgr, agent, agentId, call, depth }) => {
  const [agentName, question] = call.args;
  if (!(agent.skills || []).includes('skill-agents-direct-access')) {
    return {
      tool: 'ask_agent',
      args: call.args,
      success: false,
      error: 'Direct agent access is not enabled for this agent.',
    };
  }
  if (depth >= 5) {
    return {
      tool: 'ask_agent',
      args: call.args,
      success: false,
      error: 'Maximum delegation depth reached.',
    };
  }

  // Same tenant bound as the roster that advertises these agents: ask_agent
  // makes the target DO work, so a guessed name must not reach past it.
  const scope = await getAgentBoardScope(agent);
  const targetAgent = agentsVisibleTo(agent, Array.from(mgr.agents.values()), scope).find(
    (candidate: any) =>
      candidate.name.toLowerCase() === (agentName || '').toLowerCase() &&
      candidate.id !== agentId &&
      candidate.enabled !== false
  ) as any;
  if (!targetAgent) {
    return {
      tool: 'ask_agent',
      args: call.args,
      success: false,
      error: `Agent "${agentName}" not found or disabled in swarm.`,
    };
  }
  if (targetAgent.status === 'busy') {
    return {
      tool: 'ask_agent',
      args: call.args,
      success: false,
      error: `Agent "${agentName}" is currently busy. Try again later.`,
    };
  }

  console.log(`💬 [Ask] ${agent.name} -> ${targetAgent.name}: "${(question || '').slice(0, 80)}"`);
  mgr._emit('agent:ask', {
    from: { id: agentId, name: agent.name },
    to: { id: targetAgent.id, name: targetAgent.name },
    question,
  });
  mgr._emit('agent:stream:start', { agentId: targetAgent.id });

  try {
    const answer = await mgr.sendMessage(
      targetAgent.id,
      `[QUESTION from ${agent.name}]: ${question}\n\nPlease provide a concise, direct answer.`,
      (chunk: any) => mgr._emit('agent:stream:chunk', { agentId: targetAgent.id, chunk }),
      depth + 1,
      { type: 'ask-question', fromAgent: agent.name }
    );
    mgr._emit('agent:stream:end', { agentId: targetAgent.id });
    mgr._emit('agent:updated', mgr._sanitize(targetAgent));
    return {
      tool: 'ask_agent',
      args: call.args,
      success: true,
      result: String(answer || ''),
    };
  } catch (err: any) {
    mgr._emit('agent:stream:end', { agentId: targetAgent.id });
    return { tool: 'ask_agent', args: call.args, success: false, error: err.message };
  }
};

// ── mcp_call ──
const handleMcpCall: ToolHandler = async ({ mgr, agent, agentId, call, streamCallback }) => {
  const [serverName, toolName] = call.args;
  const nativeArguments = call.nativeArguments?.arguments;

  if (!serverName || !serverName.trim()) {
    const errMsg = 'MCP call requires a server name.';
    return { tool: 'mcp_call', args: call.args, success: false, error: errMsg };
  }
  if (!toolName || !toolName.trim()) {
    const errMsg = 'MCP call requires a tool name.';
    return { tool: 'mcp_call', args: call.args, success: false, error: errMsg };
  }

  // ── Tool Hooks: check MCP calls ──
  const mcpHookResult = checkToolHooks(agent.toolHooks, 'mcp_call', call.args);
  if (!mcpHookResult.allowed) {
    console.log(
      `🛡️ [ToolHook] Blocked mcp_call for agent "${agent.name}": ${mcpHookResult.message}`
    );
    if (streamCallback) streamCallback(`\n✗ mcp_call — blocked by security rule\n`);
    return { tool: 'mcp_call', args: call.args, success: false, error: mcpHookResult.message };
  }

  // ── Plugin gate: server must be enabled via agent plugins, board plugins,
  //    or direct agent.mcpServers. The LLM may "remember" a tool from a
  //    previous run when more plugins were enabled — refuse to dispatch it.
  const access = await mcpAccess(agent, mgr.skillManager);
  const { serverIds: _allowedMcpIds, auth } = access;

  // Resolve the requested server name to a known id without triggering
  // builtin auto-registration (we don't want to "wake up" a server the
  // agent isn't allowed to use just to deny it).
  const _requestedNameLc = String(serverName).toLowerCase();
  let _resolvedServerId: string | null = null;
  for (const s of mgr.mcpManager.servers.values()) {
    if (s.name && s.name.toLowerCase() === _requestedNameLc) {
      _resolvedServerId = s.id;
      break;
    }
    if (s.id && s.id.toLowerCase() === _requestedNameLc) {
      _resolvedServerId = s.id;
      break;
    }
  }
  if (!_resolvedServerId) {
    const _builtin = findBuiltinMcpServer(serverName);
    if (_builtin) _resolvedServerId = _builtin.id;
  }

  if (!_resolvedServerId || !_allowedMcpIds.has(_resolvedServerId)) {
    const errMsg =
      `MCP server "${serverName}" is not enabled for this agent. ` +
      `The agent must have a plugin that provides this server in its own plugin list, ` +
      `or in the current board's plugin list. ` +
      `This tool is not available in this run.`;
    console.log(
      `🛡️ [MCP Gate] Blocked mcp_call for ${serverName}/${toolName} on agent "${agent.name}": server not in enabled plugin set`
    );
    if (streamCallback)
      streamCallback(
        `\n✗ MCP: ${serverName} → ${toolName} — blocked: server not enabled for this agent\n`
      );
    mgr._emit('agent:tool:error', {
      agentId,
      agentName: agent.name,
      project: agent.project || null,
      tool: 'mcp_call',
      error: errMsg,
    });
    return { tool: 'mcp_call', args: call.args, success: false, error: errMsg };
  }

  // A deferred skill is delivered instead of running its first call
  // (skillLoading.ts gateDeferredSkill): its rules must precede any action.
  const skillText = await gateDeferredSkill(
    agent,
    agentId,
    _resolvedServerId,
    access,
    mgr.mcpManager
  );
  if (skillText) {
    if (streamCallback) streamCallback(`\n📘 Skill loaded for ${serverName}\n`);
    return { tool: 'mcp_call', args: call.args, success: false, error: skillText };
  }
  const target = mcpToolTarget(_resolvedServerId, toolName, nativeArguments);
  const mcpLabel = `MCP: ${serverName} → ${toolName}${target ? ' ' + target : ''}`;
  agent.currentThinking = mcpLabel;
  mgr._emit('agent:thinking', { agentId, thinking: mcpLabel });
  mgr._emit('agent:tool:start', {
    agentId,
    agentName: agent.name,
    project: agent.project || null,
    tool: 'mcp_call',
    args: call.args,
  });

  try {
    if (
      nativeArguments === null ||
      typeof nativeArguments !== 'object' ||
      Array.isArray(nativeArguments)
    ) {
      throw new Error(`MCP call ${toolName} requires an arguments object.`);
    }
    const parsedArgs = nativeArguments;
    const mcpResult = await mgr.mcpManager.callToolByNameForAgent(
      serverName,
      toolName,
      parsedArgs,
      agentId,
      auth,
      agent.boardId || null
    );

    streamCallback?.(toolProgress(mcpResult.success, mcpLabel));

    mgr._emit('agent:tool:result', {
      agentId,
      agentName: agent.name,
      project: agent.project || null,
      tool: 'mcp_call',
      args: call.args,
      success: mcpResult.success,
      preview: (mcpResult.result || '').slice(0, 300),
    });
    return { tool: 'mcp_call', args: call.args, ...mcpResult };
  } catch (mcpErr: any) {
    console.error(`❌ [MCP] Agent "${agent.name}" mcp_call failed: ${mcpErr.message}`);
    streamCallback?.(toolProgress(false, `${mcpLabel}: ${mcpErr.message}`));
    mgr._emit('agent:tool:error', {
      agentId,
      agentName: agent.name,
      project: agent.project || null,
      tool: 'mcp_call',
      error: mcpErr.message,
    });
    return { tool: 'mcp_call', args: call.args, success: false, error: mcpErr.message };
  }
};

// ── todo_write(items) ──
// Replaces the agent's plan for the task it is executing (agentManager/taskPlan.ts).
// The plan is persisted with the agent and re-injected into the system prompt
// on every turn of that task, so it survives pruning and compaction.
const handleTodoWrite: ToolHandler = async ({ mgr, agent, agentId, call, streamCallback }) => {
  const parsed = normalizeTodoItems(call.nativeArguments?.items);
  if (!parsed.ok) {
    return { tool: 'todo_write', args: call.args, success: false, error: parsed.error };
  }
  const taskId = await resolveExecutingTaskId(agentId);
  const plan = setTaskPlan(agent, taskId, parsed.items);
  await saveAgent(agent);
  mgr._emit('agent:plan', {
    agentId,
    taskId: plan.taskId,
    items: plan.items,
    updatedAt: plan.updatedAt,
  });
  if (streamCallback) {
    streamCallback(
      plan.items.length > 0
        ? `\n📝 Plan updated (${taskPlanProgress(plan.items)})\n`
        : '\n📝 Plan cleared\n'
    );
  }
  return {
    tool: 'todo_write',
    args: call.args,
    success: true,
    result:
      plan.items.length > 0
        ? `Plan saved (${taskPlanProgress(plan.items)}):\n${renderTaskPlan(plan.items)}`
        : 'Plan cleared.',
  };
};

export const HANDLERS: Record<string, ToolHandler> = {
  todo_write: handleTodoWrite,
  report_error: handleReportError,
  update_task: handleUpdateTask,
  move_task_to_board: handleMoveTaskToBoard,
  delete_task: handleDeleteTask,
  list_boards: handleListBoards,
  list_tasks: handleListTasks,
  list_projects: handleListProjects,
  list_my_tasks: handleListMyTasks,
  check_status: handleCheckStatus,
  load_skill: handleLoadSkill,
  search_skill: handleSearchSkill,
  create_skill: handleCreateSkill,
  update_skill: handleUpdateSkill,
  delete_skill: handleDeleteSkill,
  ask_agent: handleAskAgent,
  mcp_call: handleMcpCall,
};
