import express, { Router, type RequestHandler } from 'express';
import { errorMessage } from '../lib/errors.js';
import { asyncHandler } from '../lib/asyncHandler.js';
import { requireRole } from '../middleware/auth.js';
import { checkBoardAccess } from '../middleware/authz.js';
import { checkAgentAccess, isInternalServiceSession } from '../lib/agentAccess.js';
import {
  getPool,
  getBoardById,
  rowToTask,
  getOAuthToken,
  getTaskById,
  getTaskTemplates,
  getTaskTemplateById,
  getOccurrencesForTemplate,
  countUnfinishedOccurrences,
  deleteTaskComment,
  getTaskTokenUsage,
} from '../services/database.js';
import { executionWindows, buildTaskCostSummary } from '../services/taskCosts.js';
import { summarizeLoopMetrics } from '../services/agentManager/loopMetrics.js';
import { buildRecurrenceConfig, nextRunAt } from '../services/taskRecurrence.js';
import { setTaskSignal, clearTaskSignal } from '../services/agentManager/tasks.js';
import { updateTaskExecutionStatus, saveTaskToDb, updateTaskFields } from '../services/database.js';
import {
  enrichAssignee,
  emitTaskUpdated,
  addTaskComment,
  applyTaskMove,
  clearExecutionOnMove,
  isAssigneeOffBoard,
  ASSIGNEE_BOARD_MISMATCH_ERROR,
} from '../services/taskMutations.js';
import { normalizeSecondaryRepos, isValidRepoFullName } from '../services/taskRepos.js';
import { validateBody } from '../lib/validate.js';
import { MAX_ATTACHMENT_BYTES, sanitizeAttachmentName } from '../lib/taskAttachments.js';
import {
  addTaskAttachment,
  deleteTaskAttachment,
  getTaskAttachmentData,
  listTaskAttachments,
  TaskAttachmentLimitError,
} from '../services/database/taskAttachments.js';
import { guessMimeType } from '../services/mcpAttachments.js';
import { projectObject, projectionIncludesField, type FieldProjection } from '../lib/projection.js';
import { parseTaskProjection } from '../services/taskProjection.js';
import { getUserBoardIdSet } from '../lib/boardAccess.js';
import { stopTaskExecution } from '../services/taskControl.js';
import { isTaskRunning } from '../services/workflow/agentSelector.js';
import {
  reorderTasksSchema,
  updateTaskSchema,
  updateTemplateSchema,
  bulkMoveSchema,
  addTaskCommentSchema,
} from '../schemas/tasks.js';
import { runnerHealthy, runnerPools } from '../services/execution/runnerRegistry.js';
import type { UpdateTaskBody } from '../schemas/tasks.js';
import type { z } from 'zod';
import type { AgentManager } from '../services/agentManager/index.js';
import type { Task } from '../services/database/tasks.js';
import { canChangeTaskRepo, REPO_GRANT_ERROR } from '../lib/repoGrant.js';
import type { SessionClaims } from '../middleware/session.js';
import type { WorkflowConfig } from '../services/workflow/taskStateMachine.js';

/** Body of PUT /tasks/reorder, derived from the schema `validateBody` runs. */
type ReorderTasksBody = z.infer<typeof reorderTasksSchema>;

/**
 * The board shape these helpers read — only the workflow columns are consulted.
 * `BoardAccessResult.board` is still `any` in middleware/authz.ts, so this is
 * the narrowest honest contract available from here.
 */
type BoardWithWorkflow = { workflow?: WorkflowConfig | null } | null | undefined;

/**
 * What `applyTaskFieldEdits` may write, which is wider than the read model on
 * five fields: the PUT body allows `null` where `rowToTask` produces
 * `undefined` (title, text, taskType, priority), and it carries `dueDate` as an
 * ISO string while `Task.dueDate` is the `Date` the pg driver returns. Stating
 * the divergence here keeps `Task` honest for every reader; the mismatch itself
 * is pre-existing and is left untouched by this annotation pass.
 */
type EditableTask = Omit<Task, 'title' | 'text' | 'taskType' | 'priority' | 'dueDate'> & {
  title?: string | null;
  text?: string | null;
  taskType?: string | null;
  priority?: string | null;
  dueDate?: Date | string | null;
};

const router = Router();

router.get(
  '/runner-nodes',
  asyncHandler(async (_req, res) => {
    const pools = await Promise.all(
      runnerPools().map(async pool => ({
        ...pool,
        online: await runnerHealthy(pool.runner, pool.node),
      }))
    );
    res.json(pools);
  })
);

const TASK_ROW_COLUMNS = [
  'id',
  'agent_id',
  'text',
  'title',
  'status',
  'board_id',
  'assignee',
  'task_type',
  'priority',
  'due_date',
  'source',
  'recurrence',
  'commits',
  'history',
  'comments',
  'error',
  'error_from_status',
  'execution_status',
  'completed_action_idx',
  'action_running',
  'action_running_agent_id',
  'action_running_mode',
  'pending_on_enter',
  'is_manual',
  'is_template',
  'template_id',
  'occurrence_seq',
  'position',
  'environment',
  'repo_provider',
  'repo_full_name',
  'secondary_repos',
  'storage_provider',
  'runner_node',
  'runner_hardware',
  'storage_path',
  'deleted_at',
  'deleted_by',
  'created_at',
  'updated_at',
  'completed_at',
  'started_at',
] as const;

function taskSelectColumns(projection: FieldProjection): string {
  return TASK_ROW_COLUMNS.map(column => {
    if (column === 'history' && !projectionIncludesField(projection, 'history')) {
      return 'NULL::jsonb AS history';
    }
    if (column === 'commits' && !projectionIncludesField(projection, 'commits')) {
      return 'NULL::jsonb AS commits';
    }
    return `t.${column}`;
  }).join(',\n           ');
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Can the authenticated user act on this task?
 *
 * Same rule, in the same order, as `requireTaskExecutionAccess`
 * (services/agentManager/tasks.ts) on the websocket side and as
 * `checkAgentAccess` (lib/agentAccess.ts) — one policy, three call surfaces:
 *   1. Task on a board → that board decides, at 'edit'. The task's `agentId`
 *      never overrides it: a task living on another tenant's board is that
 *      tenant's, whoever the executing agent belongs to.
 *   2. Board-less task → its OWNING agent decides, via `checkAgentAccess`, so an
 *      agent whose `owner_id` is NULL (created before the column existed, or
 *      dropped back to NULL by the `ON DELETE SET NULL` in
 *      services/database/baseSchema.ts) is admin-only instead of readable and
 *      writable by every authenticated user.
 *   3. Neither board nor agent → admin only, like the socket path. Orphaned rows
 *      are no longer left open "so they stay deletable".
 *
 * Fail-closed throughout: a missing board, a revoked share or a DB error all
 * end in a denial, never in a grant.
 */
async function requireTaskAccess(mgr: AgentManager, task: Task, user: SessionClaims) {
  if (!user) return false;
  // Admin (and the API's own internal service session, which carries no
  // userId) short-circuit exactly as they do in checkAgentAccess.
  if (user.role === 'admin' || isInternalServiceSession(user)) return true;
  if (!user.userId) return false;

  // 1. Board-scoped task: the board decides, at the mutating level.
  if (task.boardId) {
    const access = await checkBoardAccess(task.boardId, user.userId, user.role, 'edit');
    return access.ok;
  }

  // 2/3. Board-less task: its actual owning agent decides; no agent → admin
  // only, and admin already returned above.
  const agent = task.agentId ? mgr.agents.get(task.agentId) : null;
  if (!agent) return false;
  return (await checkAgentAccess(agent, user, 'edit')).ok;
}

/** Log an audit event for task operations */
async function auditLog(
  action: string,
  taskId: string | null,
  userId: string,
  username: string,
  details: Record<string, unknown> | null = null
) {
  const pool = getPool();
  if (!pool) return;
  try {
    await pool.query(
      `INSERT INTO task_audit_logs (task_id, action, user_id, username, details)
       VALUES ($1, $2, $3, $4, $5)`,
      [taskId, action, userId, username, details ? JSON.stringify(details) : null]
    );
  } catch (err) {
    console.error('Failed to write task audit log:', errorMessage(err));
  }
}

/** Validate destination board access (exists + user has write permission) */
async function validateBoardAccess(
  boardId: string | null | undefined,
  userId: string,
  userRole: string
) {
  if (!boardId) return { ok: true, board: null };
  const access = await checkBoardAccess(boardId, userId, userRole, 'edit');
  if (!access.ok) {
    return {
      ok: false,
      error: access.error || 'No write access to destination board',
      status: access.status || 403,
    };
  }
  return { ok: true, board: access.board };
}

/** Validate that a column exists in a board; fallback to first column */
function validateColumn(board: BoardWithWorkflow, columnId: string | undefined) {
  if (!board?.workflow?.columns?.length) return columnId;
  const exists = board.workflow.columns.some(c => c.id === columnId);
  if (exists) return columnId;
  return board.workflow.columns[0].id;
}

/** Look up a task by id from the DB (the single source of truth). `agentId` is
 * accepted for call-site compatibility but not needed — ids are globally unique. */
export async function getMemTask(_mgr: AgentManager, _agentId: unknown, taskId: string) {
  return getTaskById(taskId);
}

/** Clear the actionRunning trio on a task object (uses delete, not = null). */
function clearActionRunning(t: Task) {
  t.actionRunning = false;
  delete t.actionRunningAgentId;
  delete t.actionRunningMode;
}

/** Whether a run is executing this task right now: its durable claim, or a run of
 *  this process that has not claimed it yet (workspace preparation). */
function hasLiveRun(task: Pick<Task, 'id' | 'actionRunning'>): boolean {
  return !!task.actionRunning || isTaskRunning(task.id);
}

/**
 * Stop the run executing THIS task before it is moved, reassigned or deleted —
 * awaited, so the move is persisted after the stop and not overwritten by it.
 * Task-scoped: stopping the executor AGENT halted every task it merely owned
 * (every card of the board for the container agent) and left other agents'
 * CLIs running unattended.
 */
async function stopTaskExecutor(mgr: AgentManager, task: Task, by: string) {
  const stopped = await stopTaskExecution(mgr, task, by).catch(err => {
    console.warn(`[Tasks] Could not stop task ${task.id} before changing it: ${errorMessage(err)}`);
    return null;
  });
  clearActionRunning(task);
  if (stopped) {
    task.history = stopped.history;
    task.executionStatus = stopped.executionStatus;
  }
}

/**
 * PUT /tasks/:id field-edit phase — apply every NON-move field on the request
 * body to `task` in place and collect the names of the fields that actually
 * changed. Move semantics (board/column/assignee-on-move) live in
 * applyTaskMove; this owns the plain editable attributes only.
 *
 * Returns `{ ok: true, editedFields }` on success, or `{ ok: false, status,
 * error }` when an assignee validation fails so the caller can surface the HTTP
 * error before anything is persisted.
 */
async function applyTaskFieldEdits(
  mgr: AgentManager,
  task: EditableTask,
  body: UpdateTaskBody,
  user: SessionClaims,
  targetBoardId: string | null = task.boardId || null
) {
  const {
    title,
    description,
    agentId,
    type,
    taskType,
    priority,
    dueDate,
    isManual,
    recurrence,
    repoFullName,
    repoProvider,
    secondaryRepos,
    storagePath,
    storageProvider,
    position,
  } = body;
  const editedFields: string[] = [];

  if (body.reasoningEffort !== undefined && body.reasoningEffort !== task.reasoningEffort) {
    task.reasoningEffort = body.reasoningEffort;
    editedFields.push('reasoningEffort');
  }
  if (body.runnerHardware !== undefined || body.runnerNode !== undefined) {
    const hardware = body.runnerHardware || null;
    const node = body.runnerHardware !== undefined ? null : body.runnerNode || null;
    if (
      hardware?.cpu !== task.runnerHardware?.cpu ||
      hardware?.gpu !== task.runnerHardware?.gpu ||
      node !== (task.runnerNode || null)
    ) {
      if (hasLiveRun(task))
        return { ok: false, status: 409, error: 'Cannot change runner placement during a run' };
      task.runnerHardware = hardware;
      task.runnerNode = node;
      editedFields.push('runnerHardware', 'runnerNode');
    }
  }
  if (title !== undefined && title !== task.title) {
    task.title = title;
    editedFields.push('title');
  }
  if (description !== undefined && description !== task.text) {
    task.text = description;
    editedFields.push('description');
  }
  if (agentId !== undefined && agentId !== task.assignee) {
    if (agentId) {
      const assignee = mgr.agents.get(agentId);
      if (!assignee) return { ok: false, status: 404, error: 'Assignee agent not found' };
      // A task may only be assigned to an agent linked to the SAME board —
      // this holds for every role, admins included, since it is a data
      // integrity rule, not a permission check (see checkBoardAccess below).
      // Checked against the board the task is ENDING UP on, so a PUT that moves
      // and reassigns in one go validates the new board, not the old one.
      if (isAssigneeOffBoard(assignee, targetBoardId)) {
        return { ok: false, status: 400, error: ASSIGNEE_BOARD_MISMATCH_ERROR };
      }
      if (user.role !== 'admin' && assignee.boardId) {
        const access = await checkBoardAccess(assignee.boardId, user.userId, user.role, 'edit');
        if (!access.ok)
          return {
            ok: false,
            status: access.status || 403,
            error: access.error || 'Access denied to assignee agent',
          };
      }
    }
    task.assignee = agentId;
    if (!editedFields.includes('assignee')) editedFields.push('assignee');
  }
  const nextTaskType = taskType !== undefined ? taskType : type;
  if (nextTaskType !== undefined && nextTaskType !== task.taskType) {
    task.taskType = nextTaskType || null;
    editedFields.push('taskType');
  }
  if (priority !== undefined && priority !== task.priority) {
    task.priority = priority;
    editedFields.push('priority');
  }
  if (dueDate !== undefined && dueDate !== task.dueDate) {
    task.dueDate = dueDate;
    editedFields.push('dueDate');
  }
  if (isManual !== undefined && isManual !== task.isManual) {
    task.isManual = !!isManual;
    editedFields.push('isManual');
  }
  if (recurrence !== undefined) {
    // Recurrence is not a field of this row: enabling it mints a RULE and
    // adopts this task as its first run, disabling it deletes that rule.
    // setTaskRecurrence mutates `task` (templateId / occurrenceSeq) so the
    // caller's save writes the linkage instead of reverting it.
    const wasRecurring = !!task.templateId || !!task.isTemplate;
    await mgr.setTaskRecurrence(task, recurrence);
    const isRecurring = !!task.templateId || !!task.isTemplate;
    if (wasRecurring !== isRecurring || (recurrence && recurrence.enabled))
      editedFields.push('recurrence');
  }
  if (repoFullName !== undefined) {
    const value = isValidRepoFullName(repoFullName) ? repoFullName : null;
    if (value !== (task.repoFullName || null)) {
      if (
        !canChangeTaskRepo(user, {
          boardId: targetBoardId,
          agentId: task.assignee || task.agentId,
        })
      )
        return { ok: false, status: 403, error: REPO_GRANT_ERROR };
      task.repoFullName = value;
      task.repoProvider = value ? repoProvider || task.repoProvider || 'github' : null;
      task.secondaryRepos = normalizeSecondaryRepos(task.secondaryRepos || [], value);
      editedFields.push('repoFullName');
    } else if (value && repoProvider !== undefined && repoProvider !== task.repoProvider) {
      task.repoProvider = repoProvider || 'github';
      editedFields.push('repoProvider');
    }
  }
  if (secondaryRepos !== undefined) {
    const oldValue = JSON.stringify(task.secondaryRepos || []);
    task.secondaryRepos = normalizeSecondaryRepos(secondaryRepos, task.repoFullName || null);
    if (JSON.stringify(task.secondaryRepos) !== oldValue) editedFields.push('secondaryRepos');
  }
  if (storagePath !== undefined) {
    const value =
      typeof storagePath === 'string' && storagePath.trim().length > 0
        ? storagePath.trim().slice(0, 500)
        : null;
    if (value !== (task.storagePath || null)) {
      task.storagePath = value;
      task.storageProvider = value ? storageProvider || task.storageProvider || 'onedrive' : null;
      editedFields.push('storagePath');
    } else if (value && storageProvider !== undefined && storageProvider !== task.storageProvider) {
      task.storageProvider = storageProvider || 'onedrive';
      editedFields.push('storageProvider');
    }
  }
  if (position !== undefined) {
    task.position = position;
  }

  return { ok: true, editedFields };
}

// ── GET /tasks — list all tasks (from the tasks table) ─────────────────────
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const pool = getPool();
    if (!pool) return res.json([]);

    const { board_id, agent_id, status, project, repo_full_name } = req.query;
    const projection = parseTaskProjection(req.query as Record<string, unknown>, 'list');
    // JOIN-based query: project name is derived from boards.project_id.
    // Repo + storage live directly on the task row.
    let query = `
    SELECT ${taskSelectColumns(projection)},
           p.id   AS _project_id,
           p.name AS _project_name
    FROM tasks t
    LEFT JOIN boards   b ON t.board_id = b.id
    LEFT JOIN projects p ON b.project_id = p.id
    WHERE t.deleted_at IS NULL
      AND t.is_template IS NOT TRUE`;
    const params: any[] = [];

    // Scope to user's accessible boards (admins see all)
    if (req.user.role !== 'admin') {
      const boardIds = await getUserBoardIdSet(req.user.userId);
      if (boardIds.size === 0) return res.json([]);
      params.push([...boardIds]);
      query += ` AND t.board_id = ANY($${params.length})`;
    }

    if (board_id) {
      params.push(board_id);
      query += ` AND t.board_id = $${params.length}`;
    }
    if (agent_id) {
      params.push(agent_id);
      query += ` AND t.agent_id = $${params.length}`;
    }
    if (status) {
      params.push(status);
      query += ` AND t.status = $${params.length}`;
    }
    if (project) {
      // Filter by project name (derived through boards.project_id)
      params.push(project);
      query += ` AND p.name = $${params.length}`;
    }
    if (repo_full_name) {
      params.push(repo_full_name);
      query += ` AND t.repo_full_name = $${params.length}`;
    }

    query += ' ORDER BY t.position ASC, t.created_at ASC';
    const result = await pool.query(query, params);

    // Enrich with agent name
    const mgr = req.app.get('agentManager');
    const tasks = result.rows.map(row => {
      const task: any = rowToTask(row);
      const agent = mgr.agents.get(task.agentId);
      task.agentName = agent?.name || null;
      enrichAssignee(mgr, task);
      return projectObject(task, projection, ['id']);
    });

    res.json(tasks);
  })
);

// ── Recurring rules ─────────────────────────────────────────────────────────
//
// A rule is a `tasks` row with `is_template`: it holds the schedule and the
// description, never appears on a board and is never executed. These routes are
// the only way to see or change one — every other task surface filters them out
// (see NOT_TEMPLATE in services/database/tasks.ts).
//
// They are declared BEFORE `/:id` for the same reason `/reorder` is: Express
// would otherwise read "templates" as a task id.

/** Access to a rule is access to its board — the same rule as for its runs. */
async function loadTemplateForRequest(
  mgr: AgentManager,
  templateId: string,
  user: SessionClaims
): Promise<{ ok: true; template: Task } | { ok: false; status: number; error: string }> {
  const template = await getTaskTemplateById(templateId);
  if (!template) return { ok: false, status: 404, error: 'Recurring rule not found' };
  if (!(await requireTaskAccess(mgr, template, user)))
    return { ok: false, status: 403, error: 'Access denied' };
  return { ok: true, template };
}

/** A rule plus the two things the panel cannot compute client-side: when it
 * next fires, and how many of its runs are still in flight. */
async function describeTemplate(mgr: AgentManager, template: Task) {
  const agent = template.agentId ? mgr.agents.get(template.agentId) : null;
  const [occurrences, inFlight] = await Promise.all([
    getOccurrencesForTemplate(template.id, 5),
    countUnfinishedOccurrences(template.id),
  ]);
  const dueAt = nextRunAt(template.recurrence, template.createdAt);
  return {
    ...template,
    agentName: agent?.name || null,
    nextRunAt: dueAt ? new Date(dueAt).toISOString() : null,
    unfinishedRuns: inFlight,
    recentRuns: occurrences.map(o => ({
      id: o.id,
      occurrenceSeq: o.occurrenceSeq,
      status: o.status,
      createdAt: o.createdAt,
      completedAt: o.completedAt || null,
      error: o.error || null,
    })),
  };
}

// ── GET /tasks/templates — list recurring rules (optionally for one board) ──
router.get(
  '/templates',
  asyncHandler(async (req, res) => {
    const boardId = typeof req.query.board_id === 'string' ? req.query.board_id : null;
    const mgr = req.app.get('agentManager');

    if (boardId) {
      if (req.user.role !== 'admin') {
        const access = await checkBoardAccess(boardId, req.user.userId, req.user.role, 'read');
        if (!access.ok) return res.status(access.status || 403).json({ error: 'Access denied' });
      }
      const templates = await getTaskTemplates(boardId);
      return res.json(await Promise.all(templates.map(t => describeTemplate(mgr, t))));
    }

    const templates = await getTaskTemplates(null);
    if (req.user.role === 'admin')
      return res.json(await Promise.all(templates.map(t => describeTemplate(mgr, t))));

    // Without a board filter, fall back to the boards the user can see.
    const boardIds = await getUserBoardIdSet(req.user.userId);
    if (boardIds.size === 0) return res.json([]);
    const visible = templates.filter(t => t.boardId && boardIds.has(t.boardId));
    res.json(await Promise.all(visible.map(t => describeTemplate(mgr, t))));
  })
);

// ── GET /tasks/templates/:id/runs — the runs one rule has spawned ──────────
router.get(
  '/templates/:id/runs',
  asyncHandler(async (req, res) => {
    const mgr = req.app.get('agentManager');
    const loaded = await loadTemplateForRequest(mgr, req.params.id, req.user);
    if (!loaded.ok) return res.status(loaded.status).json({ error: loaded.error });
    const limit = Math.min(Math.max(parseInt(req.query.limit as string) || 50, 1), 200);
    res.json(await getOccurrencesForTemplate(loaded.template.id, limit));
  })
);

// ── PUT /tasks/templates/:id — edit a rule (schedule and/or description) ────
router.put(
  '/templates/:id',
  validateBody(updateTemplateSchema),
  asyncHandler(async (req, res) => {
    const mgr = req.app.get('agentManager');
    const loaded = await loadTemplateForRequest(mgr, req.params.id, req.user);
    if (!loaded.ok) return res.status(loaded.status).json({ error: loaded.error });
    const template: EditableTask = loaded.template;
    const { title, description, recurrence } = req.body;

    if (title !== undefined) template.title = title;
    if (description !== undefined) template.text = description || '';
    if (recurrence !== undefined) {
      if (recurrence && recurrence.enabled === false) {
        // Same meaning as unchecking the box on a card: the rule goes away.
        await mgr.deleteTask(template.agentId, template.id);
        await auditLog('recurrence_delete', template.id, req.user.userId, req.user.username, {
          taskTitle: template.title || template.text?.slice(0, 100),
        });
        return res.json({ ok: true, deleted: true });
      }
      template.recurrence = buildRecurrenceConfig(recurrence, { prev: template.recurrence });
    }
    await saveTaskToDb(template as Task);
    await auditLog('recurrence_update', template.id, req.user.userId, req.user.username, {
      intervalMinutes: template.recurrence?.intervalMinutes,
      onOverlap: template.recurrence?.onOverlap,
    });
    res.json(await describeTemplate(mgr, template as Task));
  })
);

// ── POST /tasks/templates/:id/run — start a run now ────────────────────────
router.post(
  '/templates/:id/run',
  asyncHandler(async (req, res) => {
    const mgr = req.app.get('agentManager');
    const loaded = await loadTemplateForRequest(mgr, req.params.id, req.user);
    if (!loaded.ok) return res.status(loaded.status).json({ error: loaded.error });
    // A manual run does NOT move the schedule: the user asked for one extra
    // run, not for the next automatic one to be postponed.
    const occurrence = await mgr._spawnOccurrence(loaded.template, {
      by: req.user.username || 'user',
      advanceClock: false,
    });
    if (!occurrence) return res.status(500).json({ error: 'Failed to start run' });
    await auditLog('recurrence_run', loaded.template.id, req.user.userId, req.user.username, {
      occurrenceId: occurrence.id,
      occurrenceSeq: occurrence.occurrenceSeq,
    });
    res.json(occurrence);
  })
);

// ── DELETE /tasks/templates/:id — stop a rule (its runs stay) ──────────────
router.delete(
  '/templates/:id',
  asyncHandler(async (req, res) => {
    const mgr = req.app.get('agentManager');
    const loaded = await loadTemplateForRequest(mgr, req.params.id, req.user);
    if (!loaded.ok) return res.status(loaded.status).json({ error: loaded.error });
    await mgr.deleteTask(loaded.template.agentId, loaded.template.id);
    await auditLog('recurrence_delete', loaded.template.id, req.user.userId, req.user.username, {
      taskTitle: loaded.template.title || loaded.template.text?.slice(0, 100),
    });
    res.json({ ok: true });
  })
);

// ── PUT /tasks/reorder — update positions for tasks in a column ────────────
// IMPORTANT: This must be defined BEFORE /:id to prevent Express from
// matching '/reorder' as a task :id parameter.
router.put(
  '/reorder',
  validateBody(reorderTasksSchema),
  asyncHandler(async (req, res) => {
    const { orderedIds }: ReorderTasksBody = req.body;

    const pool = getPool();
    if (!pool) return res.status(500).json({ error: 'Database not available' });

    const mgr = req.app.get('agentManager');

    // Verify user has access to at least the first task's board
    if (req.user.role !== 'admin') {
      const firstTask = await mgr.getTask(orderedIds[0]);
      if (firstTask?.boardId) {
        const access = await validateBoardAccess(firstTask.boardId, req.user.userId, req.user.role);
        if (!access.ok) return res.status(access.status).json({ error: access.error });
      }
    }

    // Update all positions in a single atomic statement so a mid-flight
    // failure can't leave the board half-reordered. The DB is the source of
    // truth — no in-memory positions to mirror.
    const positions = orderedIds.map((_, index) => index);
    await pool.query(
      `UPDATE tasks SET position = u.pos, updated_at = NOW()
     FROM unnest($1::uuid[], $2::bigint[]) AS u(id, pos)
     WHERE tasks.id = u.id`,
      [orderedIds, positions]
    );

    res.json({ ok: true, count: orderedIds.length });
  })
);

// ── PUT /tasks/:id — update a task ──────────────────────────────────────────
router.put(
  '/:id',
  validateBody(updateTaskSchema),
  asyncHandler(async (req, res) => {
    const mgr = req.app.get('agentManager');
    const task = await getTaskById(req.params.id);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (!(await requireTaskAccess(mgr, task, req.user))) {
      return res.status(403).json({ error: 'Access denied' });
    }

    const { column, agentId, boardId } = req.body;
    const now = new Date().toISOString();
    const username = req.user?.username || 'user';

    // ── A running task is stopped before it is moved or handed to another
    //    agent (after the validations below, right before the change) ────────
    const wantsColumnChange = column !== undefined && column !== task.status;
    const wantsBoardChange = boardId !== undefined && boardId !== (task.boardId || null);
    const wantsReassign = agentId !== undefined && (agentId || null) !== (task.assignee || null);
    const mustStop = hasLiveRun(task) && (wantsColumnChange || wantsBoardChange || wantsReassign);

    const oldBoardId = task.boardId || null;

    // ── Resolve the move destination (board access + column validity) ──────
    // These are the HTTP-facing validations; the mutation itself is delegated to
    // applyTaskMove so PUT and bulk-move share one move core.
    let targetBoard: { id: string; name: string | null; oldName: string | null } | null = null;
    let targetColumn: string | undefined;
    if (boardId !== undefined && boardId !== oldBoardId) {
      const access = await validateBoardAccess(boardId, req.user.userId, req.user.role);
      if (!access.ok) return res.status(access.status).json({ error: access.error });

      let oldBoardName = null;
      if (oldBoardId) {
        const oldBoard = await getBoardById(oldBoardId);
        oldBoardName = oldBoard?.name || null;
      }
      targetBoard = { id: boardId, name: access.board?.name || null, oldName: oldBoardName };

      // Validate/reset column for the new board.
      if (column !== undefined && access.board) {
        targetColumn = validateColumn(access.board, column);
      } else if (access.board) {
        targetColumn = access.board.workflow?.columns?.[0]?.id || task.status;
      }
    } else if (column !== undefined && column !== task.status) {
      // Validate the requested column exists in the task's current board
      // workflow. Without this, callers could push tasks into arbitrary
      // unknown columns, breaking board rendering and transitions.
      const currentBoardId = task.boardId || null;
      if (currentBoardId) {
        const currentBoard = await getBoardById(currentBoardId);
        const cols = currentBoard?.workflow?.columns;
        if (cols?.length && !cols.some((c: any) => c.id === column)) {
          const validIds = cols.map((c: any) => c.id).join(', ');
          return res.status(400).json({
            error: `Invalid column "${column}" for board "${currentBoard?.name || currentBoardId}". Valid columns: ${validIds}`,
          });
        }
      }
      targetColumn = column;
    }

    // The task as read: the move persists only what this request changes.
    const baseline = structuredClone(task);

    // ── Field-edit phase (plain editable attributes) ───────────────────────
    const edits = await applyTaskFieldEdits(
      mgr,
      task,
      req.body,
      req.user,
      targetBoard ? targetBoard.id : oldBoardId
    );
    if (!edits.ok) return res.status(edits.status).json({ error: edits.error });
    const editedFields = edits.editedFields;

    if (mustStop) await stopTaskExecutor(mgr, task, username);

    // ── Apply the move (mutate + history + persist + signal + auto-refine) ──
    const { statusChanged, boardChanged } = await applyTaskMove(mgr, task, {
      targetBoard,
      targetColumn,
      username,
      now,
      bulk: false,
      editedFields,
      unassignOnStatusChange: agentId === undefined,
      setTaskSignal,
      baseline,
    });

    // ── Notifications ──────────────────────────────────────────────────────
    if (boardChanged) {
      mgr._emit('task:moved', {
        taskId: task.id,
        fromBoard: oldBoardId,
        toBoard: task.boardId,
        fromBoardName: targetBoard?.oldName ?? null,
        toBoardName: targetBoard?.name ?? null,
        column: task.status,
        movedBy: username,
      });
    }
    emitTaskUpdated(mgr, task);

    await auditLog('update', req.params.id, req.user.userId, username, {
      boardChanged,
      statusChanged,
      editedFields,
      fromBoard: boardChanged ? oldBoardId : undefined,
      toBoard: boardChanged ? task.boardId : undefined,
    });

    res.json(task);
  })
);

// ── POST /tasks/bulk-move — move multiple tasks to another board/column ──────
router.post(
  '/bulk-move',
  validateBody(bulkMoveSchema),
  asyncHandler(async (req, res) => {
    const { taskIds, boardId, column } = req.body;

    const mgr = req.app.get('agentManager');
    const username = req.user?.username || 'user';

    const access = await validateBoardAccess(boardId, req.user.userId, req.user.role);
    if (!access.ok) return res.status(access.status).json({ error: access.error });

    const targetColumn = column
      ? validateColumn(access.board, column)
      : access.board?.workflow?.columns?.[0]?.id || 'todo';

    const now = new Date().toISOString();
    const results: {
      moved: { taskId: string; title: string }[];
      failed: { taskId: string; error: string }[];
    } = { moved: [], failed: [] };

    for (const taskId of taskIds) {
      const task = await mgr.getTask(taskId);
      if (!task) {
        results.failed.push({ taskId, error: 'Task not found' });
        continue;
      }
      if (!(await requireTaskAccess(mgr, task, req.user))) {
        results.failed.push({ taskId, error: 'Access denied' });
        continue;
      }
      // Stop the run executing this task (only this task), awaited so the move
      // below is persisted after the stop.
      if (hasLiveRun(task)) await stopTaskExecutor(mgr, task, username);
      const baseline = structuredClone(task);

      const oldBoardId = task.boardId || null;
      let oldBoardName = null;
      if (oldBoardId) {
        const ob = await getBoardById(oldBoardId);
        oldBoardName = ob?.name || null;
      }

      // Same move core as PUT /tasks/:id — mutate, record history, persist, and
      // fire the stop-signal / auto-refine side-effects. Only the emit stays here.
      await applyTaskMove(mgr, task, {
        targetBoard: { id: boardId, name: access.board?.name || null, oldName: oldBoardName },
        targetColumn,
        username,
        now,
        bulk: true,
        setTaskSignal,
        baseline,
      });

      emitTaskUpdated(mgr, task);
      results.moved.push({ taskId: task.id, title: task.title || task.text?.slice(0, 60) });
    }

    mgr._emit('task:bulk-moved', {
      boardId,
      boardName: access.board?.name || null,
      column: targetColumn,
      count: results.moved.length,
      movedBy: username,
    });

    await auditLog('bulk_move', null, req.user.userId, username, {
      boardId,
      column: targetColumn,
      movedCount: results.moved.length,
      failedCount: results.failed.length,
    });

    res.json(results);
  })
);

// ── POST /tasks/:id/stop — task-level stop (clears stuck actionRunning) ────
// Used as a fallback when the executor agent has been recycled and the
// agent-level stop endpoint returns 404. Clears actionRunning flags and
// signals any waiting workflow loop, but does NOT relaunch the task.
router.post(
  '/:id/stop',
  asyncHandler(async (req, res) => {
    const mgr = req.app.get('agentManager');
    const task = await mgr.getTask(req.params.id);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (!(await requireTaskAccess(mgr, task, req.user))) {
      return res.status(403).json({ error: 'Access denied' });
    }

    await stopTaskExecution(mgr, task, req.user.username || req.user.userId);
    res.json({ ok: true });
  })
);

// ── POST /tasks/:id/approve — let agents work on an external task ───────────
//
// A task created through an insert key (webhook, integration, public form) is
// `untrusted`: no workflow action, no execution, no listing reaches an agent
// until a person reads it and approves it here (lib/taskTrust.ts). Approval
// does NOT make the text trusted — the task stays external and runs under the
// restricted security profile (services/security/externalRunProfile.ts).
//
// Only a HUMAN session may approve. The internal service session is refused by
// name: it is what agents and runners hold, and an agent that could approve
// would approve the very text that told it to.
router.post(
  '/:id/approve',
  asyncHandler(async (req, res) => {
    const mgr = req.app.get('agentManager');
    if (!req.user?.userId || isInternalServiceSession(req.user)) {
      return res.status(403).json({ error: 'Approving an external task requires a user session' });
    }
    const task = await getTaskById(req.params.id);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (!(await requireTaskAccess(mgr, task, req.user))) {
      return res.status(403).json({ error: 'Access denied' });
    }
    if (task.trustLevel !== 'untrusted') {
      return res.status(409).json({
        error:
          task.trustLevel === 'approved'
            ? 'Task is already approved'
            : 'Task was created inside the organisation and needs no approval',
      });
    }

    const by = req.user.username || req.user.userId;
    const flags = (task.securityFlags || []).map(f => f.code);
    const updated = await updateTaskFields(task.id, {
      trustLevel: 'approved',
      historyAppend: [
        { at: new Date().toISOString(), by, type: 'trust_approved', status: task.status, flags },
      ],
    });
    if (!updated) return res.status(500).json({ error: 'Failed to approve task' });
    await auditLog('task_approved', task.id, req.user.userId, by, { flags });

    mgr._emit('task:updated', { agentId: updated.agentId, task: updated });
    // The column's on-entry actions were skipped while it waited: run them now.
    mgr._checkAutoRefine({ ...updated, agentId: updated.agentId }, { by });
    res.json(updated);
  })
);

// ── PATCH /tasks/:id/clear-stopped — clear the "stopped" execution status ───
router.patch(
  '/:id/clear-stopped',
  asyncHandler(async (req, res) => {
    const mgr = req.app.get('agentManager');
    const task = await mgr.getTask(req.params.id);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (!(await requireTaskAccess(mgr, task, req.user))) {
      return res.status(403).json({ error: 'Access denied' });
    }

    clearTaskSignal(req.params.id, 'stopped');
    // A 'watching' marker left by an earlier wait would keep the task loop away.
    clearTaskSignal(req.params.id, 'watching');
    await updateTaskExecutionStatus(req.params.id, null);

    // Reset circuit breaker so the task loop doesn't skip this task
    mgr._taskResumeFailures?.delete(req.params.id);

    task.executionStatus = null;
    const startedAt = new Date().toISOString();

    // If task is in 'error' status, restore it to the previous active status
    // so the task loop picks it up for re-execution.
    if (task.status === 'error') {
      const restoreStatus = task.errorFromStatus || 'pending';
      await mgr.setTaskStatus(task.agentId, task.id, restoreStatus, { by: 'user' });
      // setTaskStatus clears startedAt — re-stamp it (persisted) so the DB-driven
      // task loop resumes the task.
      await updateTaskFields(req.params.id, { startedAt });
      task.status = restoreStatus;
    } else {
      // For non-error tasks, persist startedAt (+ cleared executionStatus) so the
      // DB-driven task loop resumes.
      task.startedAt = startedAt;
      await updateTaskFields(req.params.id, { startedAt, executionStatus: null });
    }
    task.startedAt = startedAt;

    mgr._emit('task:updated', { agentId: task.agentId, task: { ...task, agentId: task.agentId } });
    res.json({ ok: true });
  })
);

// ── POST /tasks/:id/retry — re-enter the column an errored task failed in ───
// Simulates the task (re)entering its originating column: the error is cleared,
// the on_enter chain is reset, and the shared move core fires auto-refine so the
// column's workflow actions run again from scratch.
router.post(
  '/:id/retry',
  asyncHandler(async (req, res) => {
    const mgr = req.app.get('agentManager');
    const username = req.user?.username || 'user';
    const task = await mgr.getTask(req.params.id);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (!(await requireTaskAccess(mgr, task, req.user))) {
      return res.status(403).json({ error: 'Access denied' });
    }
    if (task.status !== 'error') {
      return res.status(409).json({ error: 'Only tasks in error can be retried' });
    }

    // errorFromStatus is the column the task failed in; fall back to the board's
    // first column when it is missing or no longer exists in the workflow.
    const board = task.boardId ? await getBoardById(task.boardId) : null;
    const targetColumn = board
      ? validateColumn(board, task.errorFromStatus || undefined)
      : task.errorFromStatus;
    if (!targetColumn) {
      return res.status(409).json({ error: 'Cannot determine the column to retry in' });
    }

    const baseline = structuredClone(task);
    task.error = null;
    task.errorFromStatus = null;
    // Fresh-start semantics: a retry must replay the whole on_enter chain.
    clearExecutionOnMove(task, { toStatus: targetColumn, full: true });
    clearTaskSignal(task.id, 'pendingOnEnter');
    mgr._taskResumeFailures?.delete(task.id);
    mgr._decideNoDecisionCounts?.delete(task.id);

    await applyTaskMove(mgr, task, { targetColumn, username, setTaskSignal, baseline });
    emitTaskUpdated(mgr, task);

    await auditLog('retry', req.params.id, req.user.userId, username, {
      column: targetColumn,
    });

    res.json(task);
  })
);

// ── DELETE /tasks/:id — soft delete ─────────────────────────────────────────
router.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const mgr = req.app.get('agentManager');
    const task = await getTaskById(req.params.id);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (!(await requireTaskAccess(mgr, task, req.user))) {
      return res.status(403).json({ error: 'Access denied' });
    }

    // Block deletion of a task a run is executing: deleting it would orphan the
    // run (its commits could no longer be linked). Judged on the run itself —
    // the owner agent's status said nothing about who executes the task.
    if (hasLiveRun(task)) {
      return res.status(409).json({ error: 'Task is being executed. Stop it first.' });
    }

    const ok = await mgr.deleteTask(task.agentId, req.params.id);
    if (!ok) return res.status(404).json({ error: 'Task not found' });

    // Record deleted_by in the database
    const pool = getPool();
    if (pool) {
      await pool
        .query('UPDATE tasks SET deleted_by = $1 WHERE id = $2', [req.user.userId, req.params.id])
        .catch(() => {});
    }

    await auditLog('soft_delete', req.params.id, req.user.userId, req.user.username, {
      taskTitle: task.title || task.text?.slice(0, 100),
      agentId: task.agentId,
    });

    res.json({ ok: true });
  })
);

// ── GET /tasks/deleted — list soft-deleted tasks (admin only) ───────────────
router.get(
  '/deleted',
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    const mgr = req.app.get('agentManager');
    const deleted = await mgr.getDeletedTasks();
    res.json(deleted);
  })
);

// ── POST /tasks/:id/restore — restore a soft-deleted task (admin only) ──────
router.post(
  '/:id/restore',
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    const mgr = req.app.get('agentManager');
    const restored = await mgr.restoreTask(req.params.id);
    if (!restored) return res.status(404).json({ error: 'Deleted task not found' });

    await auditLog('restore', req.params.id, req.user.userId, req.user.username, {
      taskTitle: restored.title || restored.text?.slice(0, 100),
      agentId: restored.agentId,
    });

    res.json(restored);
  })
);

// ── DELETE /tasks/:id/permanent — permanently delete (admin only) ───────────
router.delete(
  '/:id/permanent',
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    const mgr = req.app.get('agentManager');

    await auditLog('hard_delete', req.params.id, req.user.userId, req.user.username);

    const ok = await mgr.hardDeleteTask(req.params.id);
    if (!ok) return res.status(404).json({ error: 'Task not found' });
    res.json({ ok: true });
  })
);

// ── GET /tasks/:id/history — view task modification history ─────────────────
router.get(
  '/:id/history',
  asyncHandler(async (req, res) => {
    const mgr = req.app.get('agentManager');
    const task = await mgr.getTask(req.params.id);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (!(await requireTaskAccess(mgr, task, req.user))) {
      return res.status(403).json({ error: 'Access denied' });
    }
    res.json(task.history || []);
  })
);

// ── GET /tasks/:id/costs — tokens, spend and agent time spent on the task ───
router.get(
  '/:id/costs',
  asyncHandler(async (req, res) => {
    const mgr = req.app.get('agentManager');
    const task = await getTaskById(req.params.id);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (!(await requireTaskAccess(mgr, task, req.user))) {
      return res.status(403).json({ error: 'Access denied' });
    }
    const windows = executionWindows(task.history);
    const usage = await getTaskTokenUsage(task.id, windows);
    res.json(buildTaskCostSummary(windows, usage, !!task.actionRunning));
  })
);

// ── GET /tasks/:id/loop-metrics — native agentic loop indicators ────────────
// Per task: turns, model calls, tool calls (duration, failures, exit codes,
// truncation), tokens, reminders and the share of context used by tool
// results — folded from the `loop-metrics` history entries chat.ts writes for
// sandbox (non-CLI) agents. See agentManager/loopMetrics.ts.
router.get(
  '/:id/loop-metrics',
  asyncHandler(async (req, res) => {
    const mgr = req.app.get('agentManager');
    const task = await getTaskById(req.params.id);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (!(await requireTaskAccess(mgr, task, req.user))) {
      return res.status(403).json({ error: 'Access denied' });
    }
    res.json(summarizeLoopMetrics(task.history));
  })
);

// ── Comments — a thread SEPARATE from the description ───────────────────────
// GET    /tasks/:id/comments              → TaskComment[] (oldest first)
// POST   /tasks/:id/comments  { text }    → the created TaskComment
// DELETE /tasks/:id/comments/:commentId   → { ok: true }
router.get(
  '/:id/comments',
  asyncHandler(async (req, res) => {
    const mgr = req.app.get('agentManager');
    const task = await getTaskById(req.params.id);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (!(await requireTaskAccess(mgr, task, req.user))) {
      return res.status(403).json({ error: 'Access denied' });
    }
    res.json(task.comments || []);
  })
);

router.post(
  '/:id/comments',
  validateBody(addTaskCommentSchema),
  asyncHandler(async (req, res) => {
    const mgr = req.app.get('agentManager');
    const task = await getTaskById(req.params.id);
    if (!task || task.isTemplate) return res.status(404).json({ error: 'Task not found' });
    if (!(await requireTaskAccess(mgr, task, req.user))) {
      return res.status(403).json({ error: 'Access denied' });
    }
    const added = await addTaskComment(mgr, task, {
      author: req.user.username || 'user',
      authorType: 'user',
      authorId: req.user.userId || null,
      text: req.body.text,
    });
    if (!added) return res.status(400).json({ error: 'Comment text is empty' });
    await auditLog('comment_add', task.id, req.user.userId, req.user.username, {
      commentId: added.comment.id,
    });
    res.status(201).json(added.comment);
  })
);

router.delete(
  '/:id/comments/:commentId',
  asyncHandler(async (req, res) => {
    const mgr = req.app.get('agentManager');
    const task = await getTaskById(req.params.id);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (!(await requireTaskAccess(mgr, task, req.user))) {
      return res.status(403).json({ error: 'Access denied' });
    }
    const updated = await deleteTaskComment(task.id, req.params.commentId);
    if (!updated) return res.status(404).json({ error: 'Comment not found' });
    emitTaskUpdated(mgr, updated, { emitAgent: false });
    await auditLog('comment_delete', task.id, req.user.userId, req.user.username, {
      commentId: req.params.commentId,
    });
    res.json({ ok: true });
  })
);

// ── Attachments — real files stored with the task (lib/taskAttachments.ts) ──
// GET    /tasks/:id/attachments                    → TaskAttachment[] (no content)
// POST   /tasks/:id/attachments?filename=<name>    raw file body → TaskAttachment
// GET    /tasks/:id/attachments/:attachmentId      → the file, as a download
// DELETE /tasks/:id/attachments/:attachmentId      → { ok: true }
// The workflow copies them onto the executing runner before each run
// (services/execution/taskAttachmentDelivery.ts).

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MIME_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;

const rawAttachmentParser = express.raw({ type: () => true, limit: MAX_ATTACHMENT_BYTES });

/** The raw body parser, answering an oversize upload with JSON instead of HTML. */
const attachmentBody: RequestHandler = function attachmentBody(req, res, next) {
  rawAttachmentParser(req, res, err => {
    if (!err) return next();
    const status = (err as { status?: number }).status || 400;
    res.status(status).json({
      error:
        status === 413
          ? `File too large (max ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB)`
          : 'Could not read the uploaded file',
    });
  });
};

router.get(
  '/:id/attachments',
  asyncHandler(async (req, res) => {
    const mgr = req.app.get('agentManager');
    const task = await getTaskById(req.params.id);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (!(await requireTaskAccess(mgr, task, req.user))) {
      return res.status(403).json({ error: 'Access denied' });
    }
    res.json(await listTaskAttachments(task.id));
  })
);

router.post(
  '/:id/attachments',
  attachmentBody,
  asyncHandler(async (req, res) => {
    const mgr = req.app.get('agentManager');
    const task = await getTaskById(req.params.id);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (!(await requireTaskAccess(mgr, task, req.user))) {
      return res.status(403).json({ error: 'Access denied' });
    }
    const data: unknown = req.body;
    if (!Buffer.isBuffer(data) || data.length === 0) {
      return res.status(400).json({ error: 'Empty file' });
    }
    const filename = sanitizeAttachmentName(req.query.filename);
    const declared = String(req.headers['content-type'] || '')
      .split(';')[0]
      .trim()
      .toLowerCase();
    const mimeType =
      MIME_RE.test(declared) && declared !== 'application/octet-stream'
        ? declared
        : guessMimeType(filename);
    try {
      const attachment = await addTaskAttachment({
        taskId: task.id,
        filename,
        mimeType,
        data,
        uploadedBy: req.user.userId || null,
        uploadedByName: req.user.username || null,
      });
      await auditLog('attachment_add', task.id, req.user.userId, req.user.username, {
        attachmentId: attachment.id,
        filename: attachment.filename,
        size: attachment.size,
      });
      res.status(201).json(attachment);
    } catch (err) {
      if (err instanceof TaskAttachmentLimitError) {
        return res.status(400).json({ error: err.message });
      }
      throw err;
    }
  })
);

router.get(
  '/:id/attachments/:attachmentId',
  asyncHandler(async (req, res) => {
    const mgr = req.app.get('agentManager');
    const task = await getTaskById(req.params.id);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (!(await requireTaskAccess(mgr, task, req.user))) {
      return res.status(403).json({ error: 'Access denied' });
    }
    const attachment = UUID_RE.test(req.params.attachmentId)
      ? await getTaskAttachmentData(task.id, req.params.attachmentId)
      : null;
    if (!attachment) return res.status(404).json({ error: 'Attachment not found' });
    // Always a download, never rendered: an uploaded HTML or SVG file must not
    // run in the application's origin.
    res.setHeader('Content-Type', attachment.mimeType);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${attachment.filename.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; ` +
        `filename*=UTF-8''${encodeURIComponent(attachment.filename)}`
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(attachment.data);
  })
);

router.delete(
  '/:id/attachments/:attachmentId',
  asyncHandler(async (req, res) => {
    const mgr = req.app.get('agentManager');
    const task = await getTaskById(req.params.id);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (!(await requireTaskAccess(mgr, task, req.user))) {
      return res.status(403).json({ error: 'Access denied' });
    }
    const removed =
      UUID_RE.test(req.params.attachmentId) &&
      (await deleteTaskAttachment(task.id, req.params.attachmentId));
    if (!removed) return res.status(404).json({ error: 'Attachment not found' });
    await auditLog('attachment_delete', task.id, req.user.userId, req.user.username, {
      attachmentId: req.params.attachmentId,
    });
    res.json({ ok: true });
  })
);

// ── GET /tasks/project-stats — aggregated task stats per project (via boards) ─
router.get(
  '/project-stats',
  asyncHandler(async (req, res) => {
    const pool = getPool();
    if (!pool) return res.json({ projects: [] });

    const days = Math.min(Math.max(parseInt(req.query.days as string) || 30, 1), 90);

    // Scope counts and project names to resources visible to the caller.
    let boardFilter = '';
    let projectFilter = '';
    let summaryParams: any[] = [];
    let dailyParams: any[] = [days];
    let daysParamIdx = 1;
    if (req.user.role !== 'admin') {
      const boardIds = await getUserBoardIdSet(req.user.userId);
      summaryParams = [[...boardIds], req.user.userId];
      dailyParams = [[...boardIds], days];
      daysParamIdx = 2;
      boardFilter = ' AND t.board_id = ANY($1)';
      projectFilter = `WHERE p.owner_id = $2
      OR EXISTS (
        SELECT 1 FROM boards visible_b
        WHERE visible_b.project_id = p.id AND visible_b.id = ANY($1)
      )`;
    }

    // 1. Per-project summary counts — join tasks → boards → projects
    const summaryResult = await pool.query(
      `
    SELECT
      p.id AS project_id,
      p.name AS project_name,
      COUNT(t.id)::int AS total,
      COUNT(*) FILTER (WHERE t.status = 'done')::int AS done,
      COUNT(*) FILTER (WHERE t.status NOT IN ('done','error','backlog'))::int AS active,
      COUNT(*) FILTER (WHERE t.status IN ('error','backlog'))::int AS waiting,
      COUNT(*) FILTER (WHERE t.task_type = 'bug')::int AS bugs,
      COUNT(*) FILTER (WHERE t.task_type = 'feature')::int AS features
    FROM projects p
    LEFT JOIN boards b ON b.project_id = p.id
    LEFT JOIN tasks t ON t.board_id = b.id AND t.deleted_at IS NULL AND t.is_template IS NOT TRUE${boardFilter ? ' AND ' + boardFilter.slice(5) : ''}
    ${projectFilter}
    GROUP BY p.id, p.name
    ORDER BY p.name
  `,
      summaryParams
    );

    // 2. Daily created/completed counts per project (last N days)
    const dailyResult = await pool.query(
      `
    SELECT project_id, day::date AS day, created, completed FROM (
      SELECT b.project_id, d.day,
        COUNT(*) FILTER (WHERE t.created_at::date = d.day)::int AS created,
        COUNT(*) FILTER (WHERE t.completed_at::date = d.day)::int AS completed
      FROM tasks t
      JOIN boards b ON t.board_id = b.id
      CROSS JOIN generate_series(
        (CURRENT_DATE - ($${daysParamIdx} || ' days')::interval)::date,
        CURRENT_DATE,
        '1 day'::interval
      ) AS d(day)
      WHERE t.deleted_at IS NULL AND t.is_template IS NOT TRUE AND b.project_id IS NOT NULL${boardFilter}
        AND (t.created_at >= CURRENT_DATE - ($${daysParamIdx} || ' days')::interval
             OR t.completed_at >= CURRENT_DATE - ($${daysParamIdx} || ' days')::interval)
      GROUP BY b.project_id, d.day
    ) sub
    WHERE created > 0 OR completed > 0
    ORDER BY project_id, day
  `,
      dailyParams
    );

    const dailyByProject: Record<string, { date: string; created: number; completed: number }[]> =
      {};
    for (const row of dailyResult.rows) {
      const key = row.project_id;
      if (!dailyByProject[key]) dailyByProject[key] = [];
      dailyByProject[key].push({
        date:
          row.day instanceof Date
            ? row.day.toISOString().split('T')[0]
            : String(row.day).split('T')[0],
        created: row.created,
        completed: row.completed,
      });
    }

    const projects = summaryResult.rows.map(r => ({
      id: r.project_id,
      name: r.project_name,
      total: r.total,
      done: r.done,
      active: r.active,
      waiting: r.waiting,
      bugs: r.bugs,
      features: r.features,
      completion: r.total > 0 ? Math.round((r.done / r.total) * 100) : 0,
      daily: dailyByProject[r.project_id] || [],
    }));

    res.json({ projects });
  })
);

// ── GET /tasks/stats — task statistics ──────────────────────────────────────
router.get(
  '/stats',
  asyncHandler(async (req, res) => {
    const pool = getPool();
    if (!pool) return res.json({ total: 0, active: 0, deleted: 0, deletionRate: 0 });

    let boardFilter = '';
    const params: any[] = [];
    if (req.user.role !== 'admin') {
      const boardIds = await getUserBoardIdSet(req.user.userId);
      if (boardIds.size === 0)
        return res.json({ total: 0, active: 0, deleted: 0, deletionRate30d: 0 });
      params.push([...boardIds]);
      boardFilter = ` AND board_id = ANY($1)`;
    }

    const [totalResult, activeResult, deletedResult, recentDeletedResult] = await Promise.all([
      pool.query(
        `SELECT COUNT(*) as count FROM tasks WHERE is_template IS NOT TRUE${boardFilter}`,
        params
      ),
      pool.query(
        `SELECT COUNT(*) as count FROM tasks WHERE deleted_at IS NULL AND is_template IS NOT TRUE${boardFilter}`,
        params
      ),
      pool.query(
        `SELECT COUNT(*) as count FROM tasks WHERE deleted_at IS NOT NULL AND is_template IS NOT TRUE${boardFilter}`,
        params
      ),
      pool.query(
        `SELECT COUNT(*) as count FROM tasks WHERE deleted_at IS NOT NULL AND is_template IS NOT TRUE AND deleted_at >= NOW() - INTERVAL '30 days'${boardFilter}`,
        params
      ),
    ]);

    const total = parseInt(totalResult.rows[0].count, 10);
    const active = parseInt(activeResult.rows[0].count, 10);
    const deleted = parseInt(deletedResult.rows[0].count, 10);
    const recentDeleted = parseInt(recentDeletedResult.rows[0].count, 10);

    res.json({
      total,
      active,
      deleted,
      deletionRate30d: total > 0 ? Math.round((recentDeleted / total) * 10000) / 100 : 0,
    });
  })
);

// ── GET /tasks/audit — view audit logs (admin only) ─────────────────────────
router.get(
  '/audit',
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    const pool = getPool();
    if (!pool) return res.json([]);

    const limit = Math.min(Math.max(parseInt(req.query.limit as string) || 50, 1), 200);
    const offset = Math.max(parseInt(req.query.offset as string) || 0, 0);

    const result = await pool.query(
      `SELECT * FROM task_audit_logs ORDER BY created_at DESC LIMIT $1 OFFSET $2`,
      [limit, offset]
    );
    res.json(result.rows);
  })
);

// ── POST /tasks/purge — purge tasks deleted more than 90 days ago (admin only)
router.post(
  '/purge',
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    const pool = getPool();
    if (!pool) return res.json({ purged: 0 });

    const retentionDays = parseInt(req.query.days as string) || 90;
    const result = await pool.query(
      "DELETE FROM tasks WHERE deleted_at IS NOT NULL AND deleted_at < NOW() - INTERVAL '1 day' * $1",
      [retentionDays]
    );

    const purged = result.rowCount || 0;
    await auditLog('bulk_purge', null, req.user.userId, req.user.username, {
      retentionDays,
      purgedCount: purged,
    });

    res.json({ purged });
  })
);

// ── Helper: extract owner/repo from task context ────────────────────────────
/**
 * `githubIssue` is read here but produced by no task row (`rowToTask` never
 * emits it), so branch 2 below is dead today. Typed as optional rather than
 * removed: deleting the branch would be a behaviour change.
 */
type TaskWithGithubIssue = Task & {
  githubIssue?: { owner?: string; repo?: string } | null;
};

async function resolveOwnerRepo(task: TaskWithGithubIssue, mgr: AgentManager) {
  // 1. task.repoFullName (stored directly on the task row)
  if (task.repoFullName && task.repoFullName.includes('/')) {
    const [owner, repo] = task.repoFullName.split('/');
    if (owner && repo) return { owner, repo };
  }
  // 2. Explicit githubIssue
  if (task.githubIssue?.owner && task.githubIssue?.repo) {
    return { owner: task.githubIssue.owner, repo: task.githubIssue.repo };
  }
  // 3. Fallback: agent's currently-active project (string in "owner/repo" form)
  const agentProject = task.agentId ? mgr.agents.get(task.agentId)?.project : undefined;
  if (agentProject && agentProject.includes('/')) {
    const [owner, repo] = agentProject.split('/');
    if (owner && repo) return { owner, repo };
  }
  return null;
}

/**
 * The subset of GitHub's `GET /repos/{owner}/{repo}/commits/{ref}` payload this
 * route consumes. `Response.json()` hands back `any`, so the shape is declared
 * where it is read rather than trusted wholesale; every field below is one the
 * response mapper actually touches.
 */
interface GitHubCommitFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
}

interface GitHubCommitResponse {
  sha: string;
  commit: { message: string; author?: { name?: string; date?: string } };
  author?: { login?: string } | null;
  stats?: { additions?: number; deletions?: number; total?: number };
  files?: GitHubCommitFile[];
}

// ── GET /tasks/:id/commits/:hash/diff — fetch commit diff from GitHub ───────
router.get(
  '/:id/commits/:hash/diff',
  asyncHandler(async (req, res) => {
    // Validate the commit hash before using it in a URL — prevents path/header injection
    // and accidental call to a different GitHub endpoint.
    if (!/^[0-9a-f]{7,40}$/i.test(req.params.hash || '')) {
      return res.status(400).json({ error: 'Invalid commit hash' });
    }

    const mgr = req.app.get('agentManager');
    const task = await mgr.getTask(req.params.id);
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (!(await requireTaskAccess(mgr, task, req.user))) {
      return res.status(403).json({ error: 'Access denied' });
    }

    if (!task.boardId) {
      return res
        .status(400)
        .json({ error: 'Task has no board — cannot resolve GitHub credentials' });
    }
    const tok = getOAuthToken('github', 'board', task.boardId);
    if (!tok || !tok.accessToken) {
      return res
        .status(400)
        .json({ error: 'No GitHub plugin connected on this board', code: 'GITHUB_NOT_CONNECTED' });
    }

    // A commit linked from one of the task's SECONDARY repos records it; any
    // other commit belongs to the task's primary repo.
    const hash = req.params.hash.toLowerCase();
    const linked = (task.commits || []).find(
      (c: { hash: string; repo?: string }) =>
        c.hash.toLowerCase().startsWith(hash) || hash.startsWith(c.hash.toLowerCase())
    );
    const secondary =
      typeof linked?.repo === 'string' && linked.repo.includes('/') ? linked.repo.split('/') : null;
    const ownerRepo = secondary
      ? { owner: secondary[0], repo: secondary[1] }
      : await resolveOwnerRepo(task, mgr);
    if (!ownerRepo) {
      return res.status(400).json({ error: 'Cannot determine GitHub repository for this task' });
    }
    // Defense-in-depth: also validate owner/repo segments derived from task data.
    if (!/^[A-Za-z0-9_.-]+$/.test(ownerRepo.owner) || !/^[A-Za-z0-9_.-]+$/.test(ownerRepo.repo)) {
      return res.status(400).json({ error: 'Invalid GitHub repository identifier' });
    }

    const resp = await fetch(
      `https://api.github.com/repos/${encodeURIComponent(ownerRepo.owner)}/${encodeURIComponent(ownerRepo.repo)}/commits/${encodeURIComponent(req.params.hash)}`,
      {
        headers: {
          Authorization: `Bearer ${tok.accessToken}`,
          Accept: 'application/vnd.github.v3+json',
          'User-Agent': 'PulsarTeam',
        },
      }
    );
    if (!resp.ok) {
      if (resp.status === 404) return res.status(404).json({ error: 'Commit not found on GitHub' });
      throw new Error(`GitHub API error: ${resp.status} ${resp.statusText}`);
    }
    const commit: GitHubCommitResponse = await resp.json();

    res.json({
      sha: commit.sha,
      message: commit.commit.message,
      author: commit.commit.author?.name || commit.author?.login || 'unknown',
      date: commit.commit.author?.date,
      stats: commit.stats,
      files: (commit.files || []).map(f => ({
        filename: f.filename,
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
        changes: f.changes,
        patch: f.patch || '',
      })),
    });
  })
);

export default router;
