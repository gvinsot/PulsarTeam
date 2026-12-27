import type { TaskDependency, TaskSocketPayload } from '../../types';

/**
 * Task dependencies as the board shows them. `blockersByTask` mirrors the rule
 * the workflow engine enforces (api/src/lib/taskDependencies.ts): change both
 * together, or a card would look free while its agent never starts.
 */
type Columns = ReadonlyArray<{ id: string }> | null | undefined;

function hasReached(status: string, requiredStatus: string, columns: Columns): boolean {
  if (status === requiredStatus) return true;
  const at = columns?.findIndex(c => c.id === status) ?? -1;
  const required = columns?.findIndex(c => c.id === requiredStatus) ?? -1;
  return at >= 0 && required >= 0 && at >= required;
}

/** Blocked task id → the tasks holding it in its current column. */
export function blockersByTask(
  tasks: TaskSocketPayload[],
  columns: Columns
): Map<string, TaskSocketPayload[]> {
  const byId = new Map(tasks.map(t => [t.id, t]));
  const blocked = new Map<string, TaskSocketPayload[]>();
  for (const task of tasks) {
    if (!task.dependencies?.length || task.status === 'done' || task.status === 'error') continue;
    const blockers: TaskSocketPayload[] = [];
    for (const dep of task.dependencies) {
      if (dep.appliesTo && dep.appliesTo !== task.status) continue;
      // Deleted, or moved to another board: it no longer blocks.
      const target = byId.get(dep.taskId);
      if (!target || target.deletedAt) continue;
      if (!hasReached(target.status || '', dep.requiredStatus, columns)) blockers.push(target);
    }
    if (blockers.length) blocked.set(task.id, blockers);
  }
  return blocked;
}

export function dependencyLabel(task: TaskSocketPayload): string {
  const text = (task.title || task.text || task.id).trim().split('\n')[0];
  return text.length > 80 ? `${text.slice(0, 79)}…` : text;
}

/** The tasks depending on `taskId`, as links whose `taskId` is the parent's. */
export function parentLinks(taskId: string, tasks: TaskSocketPayload[]): TaskDependency[] {
  return tasks.flatMap(parent =>
    (parent.dependencies || [])
      .filter(dep => dep.taskId === taskId)
      .map(dep => ({ ...dep, taskId: parent.id }))
  );
}

/** Keep only links to tasks still on the board; the API refuses the others. */
export function knownLinks(links: TaskDependency[], tasks: TaskSocketPayload[]): TaskDependency[] {
  const ids = new Set(tasks.map(t => t.id));
  return links.filter(link => ids.has(link.taskId));
}

/**
 * A parent link lives on the parent: turn the wanted links of `taskId` into the
 * dependency lists to write, for the parents that change only.
 */
export function parentUpdates(
  taskId: string,
  links: TaskDependency[],
  tasks: TaskSocketPayload[]
): { id: string; dependencies: TaskDependency[] }[] {
  const wanted = new Map(links.map(link => [link.taskId, link]));
  const updates: { id: string; dependencies: TaskDependency[] }[] = [];
  for (const parent of tasks) {
    const current = parent.dependencies || [];
    const before = current.find(dep => dep.taskId === taskId);
    const link = wanted.get(parent.id);
    if (!before && !link) continue;
    if (
      before &&
      link &&
      before.requiredStatus === link.requiredStatus &&
      before.appliesTo === link.appliesTo
    )
      continue;
    const others = knownLinks(
      current.filter(dep => dep.taskId !== taskId),
      tasks
    );
    updates.push({ id: parent.id, dependencies: link ? [...others, { ...link, taskId }] : others });
  }
  return updates;
}
