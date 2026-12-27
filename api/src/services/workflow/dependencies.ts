/** Task dependencies against the live board: enforcement and write validation. */
import { getWorkflowForBoard } from '../configManager.js';
import { getBoardDependencyEdges, getDependencyTargets } from '../database/taskDependencies.js';
import {
  applicableDependencies,
  blockingDependencies,
  createsCycle,
  MAX_TASK_DEPENDENCIES,
  normalizeDependencies,
  type TaskDependency,
} from '../../lib/taskDependencies.js';
import { errorMessage } from '../../lib/errors.js';
import type { McpDependencyInput } from '../../schemas/tasks.js';
import { resolveWorkflowStatus } from './columnIds.js';
import type { WorkflowConfig } from './taskStateMachine.js';

type DependentTask = {
  id: string;
  boardId?: string | null;
  status: string;
  dependencies?: TaskDependency[] | null;
};

export const TASK_BLOCKED_MESSAGE =
  'Task is blocked: a task it depends on has not reached the required step';

/**
 * The subset of `tasks` held back by a dependency, by id. One query for the
 * whole batch, none when no dependency applies. When the board or the tasks
 * depended on cannot be read, the task counts as blocked until the next check.
 */
export async function findBlockedTaskIds(
  tasks: DependentTask[],
  workflows?: ReadonlyMap<string | null, WorkflowConfig>
): Promise<Set<string>> {
  const candidates = tasks.filter(t => applicableDependencies(t).length > 0);
  if (candidates.length === 0) return new Set();
  try {
    const targets = await getDependencyTargets([
      ...new Set(candidates.flatMap(t => applicableDependencies(t).map(d => d.taskId))),
    ]);
    const cache = new Map<string | null, WorkflowConfig>(workflows || []);
    const blocked = new Set<string>();
    for (const task of candidates) {
      const boardId = task.boardId || null;
      let workflow = cache.get(boardId);
      if (!workflow) {
        workflow = await getWorkflowForBoard(boardId);
        cache.set(boardId, workflow);
      }
      if (blockingDependencies(task, targets, workflow.columns).length > 0) blocked.add(task.id);
    }
    return blocked;
  } catch (err) {
    console.error('[TaskDependencies] check failed, holding the tasks:', errorMessage(err));
    return new Set(candidates.map(t => t.id));
  }
}

export async function isTaskBlocked(
  task: DependentTask,
  workflow?: WorkflowConfig
): Promise<boolean> {
  const known = workflow ? new Map([[task.boardId || null, workflow]]) : undefined;
  return (await findBlockedTaskIds([task], known)).has(task.id);
}

/**
 * Validate the dependencies a request wants on a task of `boardId` (`taskId` is
 * null for a task being created). They stay within one board: its columns are
 * the steps, and access to it was checked by the caller, so a task of another
 * tenant can be neither referenced nor probed.
 */
export async function validateDependencies(
  taskId: string | null,
  boardId: string | null | undefined,
  raw: unknown
): Promise<{ ok: true; dependencies: TaskDependency[] } | { ok: false; error: string }> {
  const dependencies = normalizeDependencies(raw);
  if (dependencies.length === 0) return { ok: true, dependencies };
  if (!boardId) return { ok: false, error: 'Only a task on a board can have dependencies' };
  if (taskId && dependencies.some(d => d.taskId === taskId)) {
    return { ok: false, error: 'A task cannot depend on itself' };
  }
  const columns = new Set((await getWorkflowForBoard(boardId)).columns?.map(c => c.id));
  for (const { requiredStatus, appliesTo } of dependencies) {
    const unknown = [requiredStatus, appliesTo].find(id => id !== null && !columns.has(id));
    if (unknown) return { ok: false, error: `Unknown board step "${unknown}" in a dependency` };
  }
  const targets = await getDependencyTargets(dependencies.map(d => d.taskId));
  if (dependencies.some(d => targets.get(d.taskId)?.boardId !== boardId)) {
    return { ok: false, error: 'A dependency must be an existing task of the same board' };
  }
  if (taskId && createsCycle(taskId, dependencies, await getBoardDependencyEdges(boardId))) {
    return { ok: false, error: 'These dependencies would make the task depend on itself' };
  }
  return { ok: true, dependencies };
}

/** Validate dependencies given to an MCP tool, whose steps may be column labels. */
export async function resolveMcpDependencies(
  taskId: string | null,
  boardId: string | null | undefined,
  input: McpDependencyInput
): ReturnType<typeof validateDependencies> {
  if (input.length === 0) return { ok: true, dependencies: [] };
  if (new Set(input.map(d => d.task_id)).size !== input.length) {
    return { ok: false, error: 'Duplicate dependency' };
  }
  const columns = boardId ? (await getWorkflowForBoard(boardId)).columns : [];
  // An unknown step is passed through: validateDependencies names it.
  const step = (value: string) => resolveWorkflowStatus(columns, value)?.id ?? value;
  return validateDependencies(
    taskId,
    boardId,
    input.map(d => ({
      taskId: d.task_id,
      requiredStatus: step(d.required_status),
      appliesTo: d.applies_to ? step(d.applies_to) : null,
    }))
  );
}

/**
 * The dependency list of `task` after an MCP edit. Only the entries being set
 * are validated: an old one whose task was deleted since must not prevent
 * editing the others.
 */
export async function mergeMcpDependencies(
  task: DependentTask & { isTemplate?: boolean },
  { set = [], remove = [] }: { set?: McpDependencyInput; remove?: string[] }
): ReturnType<typeof validateDependencies> {
  if (task.isTemplate) return { ok: false, error: 'A recurring rule cannot have dependencies' };
  const current = task.dependencies || [];
  const removed = new Set(remove);
  if (set.some(d => removed.has(d.task_id))) {
    return { ok: false, error: 'The same dependency cannot be both set and removed' };
  }
  const missing = remove.find(id => !current.some(d => d.taskId === id));
  if (missing) {
    const known = current.map(d => d.taskId).join(', ') || 'none';
    return { ok: false, error: `Not a dependency: ${missing}. Current dependencies: ${known}` };
  }
  const changes = await resolveMcpDependencies(task.id, task.boardId, set);
  if (!changes.ok) return changes;
  // Later entries win, in the position of the one they replace.
  const dependencies = normalizeDependencies([
    ...current.filter(d => !removed.has(d.taskId)),
    ...changes.dependencies,
  ]);
  if (dependencies.length > MAX_TASK_DEPENDENCIES) {
    return { ok: false, error: `A task can have at most ${MAX_TASK_DEPENDENCIES} dependencies` };
  }
  return { ok: true, dependencies };
}
