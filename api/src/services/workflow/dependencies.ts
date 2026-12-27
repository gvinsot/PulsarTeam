/** Task dependencies against the live board: enforcement and write validation. */
import { getWorkflowForBoard } from '../configManager.js';
import { getBoardDependencyEdges, getDependencyTargets } from '../database/taskDependencies.js';
import {
  applicableDependencies,
  blockingDependencies,
  createsCycle,
  normalizeDependencies,
  type TaskDependency,
} from '../../lib/taskDependencies.js';
import { errorMessage } from '../../lib/errors.js';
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
