/**
 * Task dependencies: "this task may not be worked on at step X until that task
 * has reached step Y". Stored on the BLOCKED task (`tasks.dependencies`); the
 * "parents" of a task are simply the tasks whose list names it.
 *
 * Pure logic, mirrored by frontend/src/components/tasks/taskDependencies.ts:
 * the board shows what the engine enforces. Change both together.
 */
export interface TaskDependency {
  /** The task depended on. */
  taskId: string;
  /** Column that task must have reached (that column or a later one). */
  requiredStatus: string;
  /** Column of the BLOCKED task the dependency applies to; null = every column. */
  appliesTo: string | null;
}

export const MAX_TASK_DEPENDENCIES = 50;

/** What is read about a task depended on. */
export interface DependencyTarget {
  id: string;
  boardId: string | null;
  status: string;
}

interface Dependent {
  boardId?: string | null;
  status: string;
  dependencies?: TaskDependency[] | null;
}

type Columns = ReadonlyArray<{ id: string }> | null | undefined;

/** Normalize the stored JSON; anything malformed is dropped. */
export function normalizeDependencies(value: unknown): TaskDependency[] {
  if (!Array.isArray(value)) return [];
  const byTask = new Map<string, TaskDependency>();
  for (const entry of value) {
    if (typeof entry?.taskId !== 'string' || typeof entry.requiredStatus !== 'string') continue;
    byTask.set(entry.taskId, {
      taskId: entry.taskId,
      requiredStatus: entry.requiredStatus,
      appliesTo: typeof entry.appliesTo === 'string' && entry.appliesTo ? entry.appliesTo : null,
    });
  }
  return [...byTask.values()];
}

/**
 * At or past the required column, in board order: a task that went on to a later
 * column (often within seconds, through the workflow) must not block again. A
 * column that is not on the board only matches exactly; 'error' never does.
 */
export function hasReached(status: string, requiredStatus: string, columns: Columns): boolean {
  if (status === requiredStatus) return true;
  const at = columns?.findIndex(c => c.id === status) ?? -1;
  const required = columns?.findIndex(c => c.id === requiredStatus) ?? -1;
  return at >= 0 && required >= 0 && at >= required;
}

/** The dependencies that apply to the task's current column. */
export function applicableDependencies(task: Dependent): TaskDependency[] {
  if (task.status === 'done' || task.status === 'error') return [];
  return (task.dependencies || []).filter(d => !d.appliesTo || d.appliesTo === task.status);
}

/**
 * The dependencies blocking `task` where it stands. A task that was deleted or
 * moved to another board no longer blocks: nobody could ever satisfy it here.
 */
export function blockingDependencies(
  task: Dependent,
  targets: ReadonlyMap<string, DependencyTarget>,
  columns: Columns
): TaskDependency[] {
  return applicableDependencies(task).filter(dep => {
    const target = targets.get(dep.taskId);
    if (!target || target.boardId !== (task.boardId || null)) return false;
    return !hasReached(target.status, dep.requiredStatus, columns);
  });
}

/** Whether giving `taskId` these dependencies would make it depend on itself. */
export function createsCycle(
  taskId: string,
  dependencies: ReadonlyArray<TaskDependency>,
  edges: ReadonlyMap<string, ReadonlyArray<TaskDependency>>
): boolean {
  const seen = new Set<string>();
  const queue = dependencies.map(d => d.taskId);
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    if (id === taskId) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const dep of edges.get(id) || []) queue.push(dep.taskId);
  }
  return false;
}
