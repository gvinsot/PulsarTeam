import express from 'express';
import { createPendingUser } from '../services/database/users.js';
import { emitPendingUsersCount, type AdminSocketEmitter } from '../services/userApproval.js';
import { asyncHandler } from '../lib/asyncHandler.js';
import { resolveSessionToken } from '../middleware/session.js';
import { isInternalServiceSession } from '../lib/agentAccess.js';
import {
  getUnseenTaskCounts,
  markTaskHumanViewed,
  markAllBoardTasksHumanViewed,
} from '../services/database/taskViews.js';
import { emitTaskUpdated } from '../services/taskMutations.js';
import {
  getProjectsForUser,
  getBoardsByUser,
  createBoard,
  updateBoard,
  deleteBoard,
  getBoardShares,
  createBoardShare,
  updateBoardShare,
  deleteBoardShare,
  logBoardAudit,
  getBoardAuditLogs,
  getAllUsers,
  getAllBoards,
  getTasksByAssignee,
  getTaskById,
  getTasksByIds,
} from '../services/database.js';
import { createProjectBoard, listProjectBoards } from '../services/database/projectBoards.js';
import { checkBoardAccess, checkProjectAccess, authorizeBoardAccess } from '../middleware/authz.js';
import { validateBody, validateQuery } from '../lib/validate.js';
import { taskPlacementSchema } from '../schemas/tasks.js';
import { validateDependencies } from '../services/workflow/dependencies.js';
import { createTaskFromRequest } from './lib/createTask.js';
import { normalizeWorkflowColumnIds } from '../services/workflow/columnIds.js';
import { applyColumnRenamesToBoardTasks } from '../services/workflow/renameBoardColumns.js';
import type { AgentManager } from '../services/agentManager/index.js';
import { DEFAULT_BOARD_WORKFLOW, normalizeBoardName } from '../services/boardDefaults.js';
import {
  boardListQuery,
  createBoardSchema,
  updateBoardSchema,
  updateWorkflowSchema,
  updatePluginsSchema,
  pluginAssignSchema,
  mcpAuthSchema,
  createShareSchema,
  updateShareSchema,
} from '../schemas/boards.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function boardRoutes(agentManager: AgentManager) {
  const router = express.Router();

  // GET / — list all boards for the current user (owned + shared)
  router.get(
    '/',
    validateQuery(boardListQuery),
    asyncHandler(async (req, res) => {
      const boards = await getBoardsByUser(req.user.userId);
      // Task and agent pickers still request only assignable Kanbans.
      if (req.query.includeProjectBoards !== 'true') return res.json(boards);
      const projects = await getProjectsForUser(req.user.userId, req.user.role);
      res.json([
        ...boards.map(board => ({ ...board, type: 'kanban' })),
        ...(await listProjectBoards(projects)),
      ]);
    })
  );

  // Counts include every column, independently of the active board or UI filters.
  router.get(
    '/unseen-task-counts',
    asyncHandler(async (req, res) => {
      const boards = await getBoardsByUser(req.user.userId);
      res.json(await getUnseenTaskCounts(boards.map(board => board.id)));
    })
  );

  // API/MCP reads and service credentials cannot acknowledge a human view.
  const isHumanBrowserSession = (req: express.Request) => {
    const user = req.user;
    if (!user?.userId || isInternalServiceSession(user)) return false;
    return resolveSessionToken(req)?.source === 'cookie';
  };

  router.post(
    '/:id/tasks/:taskId/viewed',
    authorizeBoardAccess('read'),
    asyncHandler(async (req, res) => {
      if (!isHumanBrowserSession(req)) {
        return res.status(403).json({ error: 'A browser session is required' });
      }
      const task = await getTaskById(req.params.taskId as string);
      if (!task || task.boardId !== req.params.id || task.isTemplate) {
        return res.status(404).json({ error: 'Task not found' });
      }
      const changed = await markTaskHumanViewed(req.params.id as string, task.id);
      if (changed) {
        // Publish the persisted acknowledgement so card indicators update for
        // every board member, alongside the board's unseen-task count.
        const viewedTask = await getTaskById(task.id);
        if (viewedTask) emitTaskUpdated(agentManager, viewedTask, { emitAgent: false });
      }
      res.json({ success: true });
    })
  );

  // Bulk acknowledgement behind the board's "mark all as seen" button. Distinct
  // path shape from /:id/tasks/:taskId/viewed, so neither route shadows the other.
  router.post(
    '/:id/tasks/viewed-all',
    authorizeBoardAccess('read'),
    asyncHandler(async (req, res) => {
      if (!isHumanBrowserSession(req)) {
        return res.status(403).json({ error: 'A browser session is required' });
      }
      const viewedIds = await markAllBoardTasksHumanViewed(req.params.id as string);
      // Same publication as the single-task route, so every board member's card
      // indicators and unseen count follow the acknowledgement.
      for (const viewedTask of await getTasksByIds(viewedIds)) {
        emitTaskUpdated(agentManager, viewedTask, { emitAgent: false });
      }
      res.json({ success: true, viewed: viewedIds.length });
    })
  );

  // POST /:id/tasks — create a board-level task (no owner agent). The create
  // modal's door when the board has no agent of its own yet: agent-less boards
  // otherwise had no way to receive a task from the UI.
  router.post(
    '/:id/tasks',
    authorizeBoardAccess('edit'),
    asyncHandler(async (req, res) => {
      if (!req.body?.text) {
        return res.status(400).json({ error: 'Text required' });
      }
      const placement = taskPlacementSchema.safeParse(req.body);
      if (!placement.success)
        return res
          .status(400)
          .json({ error: placement.error.issues[0]?.message || 'Invalid runner placement' });
      const deps = await validateDependencies(
        null,
        req.params.id as string,
        placement.data.dependencies
      );
      if (!deps.ok) return res.status(400).json({ error: deps.error });
      const task = await createTaskFromRequest(agentManager, req, {
        agentId: null,
        boardId: req.params.id as string,
        dependencies: deps.dependencies,
      });
      if (!task) return res.status(500).json({ error: 'Failed to create task' });
      res.status(201).json(task);
    })
  );

  // GET /tasks/by-assignee/:agentId
  router.get(
    '/tasks/by-assignee/:agentId',
    asyncHandler(async (req, res) => {
      const targetAgentId = req.params.agentId;
      const boards = await getBoardsByUser(req.user.userId);
      const userBoardIds = new Set(boards.map(b => b.id));
      const allAgents = agentManager.getAllForUser(req.user.userId, req.user.role, userBoardIds);
      const accessibleIds = new Set(allAgents.map((a: any) => a.id));
      const nameById = new Map(allAgents.map((a: any) => [a.id, a.name]));
      // DB query: tasks assigned to the agent (or its own unassigned tasks),
      // scoped to owners the caller can access — mirrors the old owner-keyed scan.
      const assigned = await getTasksByAssignee(targetAgentId);
      const tasks = assigned
        .filter(task => task.agentId && accessibleIds.has(task.agentId))
        .map(task => ({
          ...task,
          _ownerId: task.agentId,
          _ownerName: nameById.get(task.agentId),
        }));
      res.json(tasks);
    })
  );

  // GET /users — list all users (for share autocomplete)
  router.get(
    '/users',
    asyncHandler(async (_req, res) => {
      const users = await getAllUsers();
      // Don't expose passwords — getAllUsers already only selects id, username, display_name, role
      res.json(users);
    })
  );

  // GET /all — admin-only: list ALL boards across all users (for Processes view)
  router.get(
    '/all',
    asyncHandler(async (req, res) => {
      if (req.user.role !== 'admin') {
        return res.status(403).json({ error: 'Admin access required' });
      }
      const boards = await getAllBoards();
      res.json(boards);
    })
  );

  // GET /:id — get a specific board (owner + shared users + admins)
  router.get(
    '/:id',
    authorizeBoardAccess('read'),
    asyncHandler(async (req, res) => {
      const { board, permission, isOwner } = req.boardAccess;
      res.json({ ...board, _permission: permission, _isOwner: isOwner });
    })
  );

  // POST / — create a new board
  router.post(
    '/',
    validateBody(createBoardSchema),
    asyncHandler(async (req, res) => {
      if (req.body.projectId) {
        const access = await checkProjectAccess(
          req.body.projectId,
          req.user.userId,
          req.user.role,
          req.body.type === 'video_campaign' ? 'admin' : 'edit'
        );
        if (!access.ok) return res.status(access.status || 403).json({ error: access.error });
        if (req.body.type === 'video_campaign') {
          const { board, created } = await createProjectBoard(access.project, req.body.type);
          if (!board) return res.status(404).json({ error: 'Project not found' });
          return res.status(created ? 201 : 200).json(board);
        }
      }
      const { name, workflow, filters } = req.body;
      const boardName = normalizeBoardName(name);
      const boardWorkflow =
        workflow && Array.isArray(workflow.columns) && workflow.columns.length > 0
          ? { columns: workflow.columns, transitions: workflow.transitions || [], version: 1 }
          : JSON.parse(JSON.stringify(DEFAULT_BOARD_WORKFLOW));
      const board = await createBoard(
        req.user.userId,
        boardName,
        boardWorkflow,
        filters || {},
        req.body.skillLoading,
        req.body.projectId
      );
      await logBoardAudit(board.id, 'create', req.user.userId, req.user.username, null, null, {
        name: boardName,
      });
      res.status(201).json({ ...board, type: 'kanban' });
    })
  );

  // PUT /:id — update a board (requires edit permission)
  router.put(
    '/:id',
    validateBody(updateBoardSchema),
    authorizeBoardAccess('edit'),
    asyncHandler(async (req, res) => {
      const fields = { ...req.body };
      const normalized = fields.workflow
        ? normalizeWorkflowColumnIds(fields.workflow, req.boardAccess.board.workflow)
        : null;
      if (normalized) fields.workflow = normalized.workflow;

      const updated = await updateBoard(req.params.id, fields);
      if (normalized?.renames.length) {
        await applyColumnRenamesToBoardTasks(
          agentManager,
          req.params.id as string,
          normalized.renames,
          req.user.username || req.user.userId || 'user'
        );
      }
      if (fields.workflow) agentManager._refreshWorkflowManagedStatuses?.();
      res.json(updated);
    })
  );

  // PUT /:id/workflow — update board workflow (requires edit permission)
  router.put(
    '/:id/workflow',
    validateBody(updateWorkflowSchema),
    authorizeBoardAccess('edit'),
    asyncHandler(async (req, res) => {
      const { board } = req.boardAccess;

      const { workflow, renames } = normalizeWorkflowColumnIds(req.body, board.workflow);
      const newWorkflow = { ...workflow, version: (board.workflow?.version || 0) + 1 };
      const updated = await updateBoard(req.params.id, { workflow: newWorkflow });
      if (renames.length) {
        await applyColumnRenamesToBoardTasks(
          agentManager,
          req.params.id as string,
          renames,
          req.user.username || req.user.userId || 'user'
        );
      }
      agentManager._refreshWorkflowManagedStatuses?.();
      res.json(updated);
    })
  );

  // ── Board Plugins ─────────────────────────────────────────────────────

  // GET /:id/plugins — get board plugins
  router.get(
    '/:id/plugins',
    authorizeBoardAccess('read'),
    asyncHandler(async (req, res) => {
      const { board } = req.boardAccess;
      res.json({
        plugins: board.plugins || [],
        skillLoading: board.skillLoading,
        mcpAuth: board.mcp_auth || {},
      });
    })
  );

  // PUT /:id/plugins — update board plugins (skill IDs array)
  router.put(
    '/:id/plugins',
    validateBody(updatePluginsSchema),
    authorizeBoardAccess('edit'),
    asyncHandler(async (req, res) => {
      const { plugins } = req.body;
      const updated = await updateBoard(req.params.id, { plugins });
      res.json(updated);
    })
  );

  // POST /:id/plugins/assign — add a plugin to the board
  router.post(
    '/:id/plugins/assign',
    validateBody(pluginAssignSchema),
    authorizeBoardAccess('edit'),
    asyncHandler(async (req, res) => {
      const { board } = req.boardAccess;
      const { pluginId } = req.body;

      // Board plugins are stored as a flat list of plugin ids.
      const currentPlugins: string[] = Array.isArray(board.plugins) ? board.plugins : [];
      if (currentPlugins.includes(pluginId)) {
        return res.json(board); // already assigned
      }
      const updated = await updateBoard(req.params.id, { plugins: [...currentPlugins, pluginId] });
      res.json(updated);
    })
  );

  // POST /:id/plugins/remove — remove a plugin from the board
  router.post(
    '/:id/plugins/remove',
    validateBody(pluginAssignSchema),
    authorizeBoardAccess('edit'),
    asyncHandler(async (req, res) => {
      const { board } = req.boardAccess;
      const { pluginId } = req.body;

      // Board plugins are stored as a flat list of plugin ids.
      const currentPlugins: string[] = Array.isArray(board.plugins) ? board.plugins : [];
      const updated = await updateBoard(req.params.id, {
        plugins: currentPlugins.filter(id => id !== pluginId),
      });
      res.json(updated);
    })
  );

  // PUT /:id/mcp-auth — update board MCP auth config
  router.put(
    '/:id/mcp-auth',
    validateBody(mcpAuthSchema),
    authorizeBoardAccess('edit'),
    asyncHandler(async (req, res) => {
      const updated = await updateBoard(req.params.id, { mcp_auth: req.body });
      res.json(updated);
    })
  );

  // DELETE /:id — delete a board (owner or admin only)
  router.delete(
    '/:id',
    authorizeBoardAccess('admin'),
    asyncHandler(async (req, res) => {
      const { board, isOwner } = req.boardAccess;
      if (!isOwner && req.user.role !== 'admin') {
        return res.status(403).json({ error: 'Only the board owner can delete it' });
      }

      await deleteBoard(req.params.id);
      await logBoardAudit(req.params.id, 'delete', req.user.userId, req.user.username, null, null, {
        name: board.name,
      });
      res.json({ success: true });
    })
  );

  // ── Sharing endpoints ─────────────────────────────────────────────────────

  // GET /:id/shares — list all shares for a board (owner or admin)
  router.get(
    '/:id/shares',
    authorizeBoardAccess('admin'),
    asyncHandler(async (req, res) => {
      const shares = await getBoardShares(req.params.id);
      res.json(shares);
    })
  );

  // POST /:id/shares — share a board with a user (owner or admin)
  router.post(
    '/:id/shares',
    validateBody(createShareSchema),
    authorizeBoardAccess('admin'),
    asyncHandler(async (req, res) => {
      const { board } = req.boardAccess;
      const { userId, username, permission } = req.body;

      // Resolve user — accept userId or username
      let targetUserId = userId;
      let targetUsername = username;
      if (!targetUserId && targetUsername) {
        const users = await getAllUsers();
        const found: { id: string; username: string } | undefined = users.find(
          u => u.username.toLowerCase() === targetUsername.toLowerCase()
        );
        let user: { id: string; username: string };
        if (found) {
          user = found;
        } else {
          // Unknown email: pre-create the account so the share is waiting on
          // the invitee's first login. It starts pending: an admin still has to
          // let this new person in, and approval is what provisions it.
          const email = String(targetUsername).trim().toLowerCase();
          if (!EMAIL_RE.test(email)) {
            return res.status(404).json({ error: `User "${targetUsername}" not found` });
          }
          const created: { id: string; username: string } = await createPendingUser(email);
          user = created;
          console.log(
            `[Auth] ${req.user.username} invited "${created.username}" (${created.id}) ` +
              `through board ${board.id}; awaiting admin approval`
          );
          await emitPendingUsersCount(req.app.get('io') as AdminSocketEmitter | undefined);
        }
        targetUserId = user.id;
        targetUsername = user.username;
      }
      if (!targetUserId) return res.status(400).json({ error: 'userId or username is required' });

      // Can't share with yourself
      if (targetUserId === req.user.userId) {
        return res.status(400).json({ error: 'Cannot share a board with yourself' });
      }

      // Can't share with the board owner
      if (targetUserId === board.user_id) {
        return res.status(400).json({ error: 'Cannot share with the board owner' });
      }

      const share = await createBoardShare(
        req.params.id,
        targetUserId,
        permission,
        req.user.userId
      );
      await logBoardAudit(
        req.params.id,
        'share',
        req.user.userId,
        req.user.username,
        targetUserId,
        targetUsername,
        { permission }
      );

      res.status(201).json(share);
    })
  );

  // PUT /:id/shares/:userId — update a share's permission (owner or admin)
  router.put(
    '/:id/shares/:userId',
    validateBody(updateShareSchema),
    authorizeBoardAccess('admin'),
    asyncHandler(async (req, res) => {
      const { permission } = req.body;

      const updated = await updateBoardShare(req.params.id, req.params.userId, permission);
      if (!updated) return res.status(404).json({ error: 'Share not found' });

      await logBoardAudit(
        req.params.id,
        'update_permission',
        req.user.userId,
        req.user.username,
        req.params.userId,
        null,
        { permission }
      );

      res.json(updated);
    })
  );

  // DELETE /:id/shares/:userId — revoke a share (owner, admin, or the shared user themselves)
  router.delete(
    '/:id/shares/:userId',
    asyncHandler(async (req, res) => {
      // Users can remove themselves from a shared board
      const isSelf = req.params.userId === req.user.userId;
      if (!isSelf) {
        const access = await checkBoardAccess(
          req.params.id as string,
          req.user.userId,
          req.user.role,
          'admin'
        );
        if (!access.ok) return res.status(access.status).json({ error: access.error });
      }

      const ok = await deleteBoardShare(req.params.id, req.params.userId);
      if (!ok) return res.status(404).json({ error: 'Share not found' });

      await logBoardAudit(
        req.params.id,
        isSelf ? 'leave' : 'revoke',
        req.user.userId,
        req.user.username,
        req.params.userId,
        null
      );

      res.json({ success: true });
    })
  );

  // GET /:id/audit — view audit logs for a board (owner or admin)
  router.get(
    '/:id/audit',
    authorizeBoardAccess('admin'),
    asyncHandler(async (req, res) => {
      const logs = await getBoardAuditLogs(req.params.id);
      res.json(logs);
    })
  );

  return router;
}
