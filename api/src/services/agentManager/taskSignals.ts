// ── Ephemeral task signals ──────────────────────────────────────────────────
// Transient coordination flags between async coroutines (NOT persisted).
const _taskSignals = new Map<string, Record<string, any>>(); // taskId -> { completed, comment, stopped, watching, pendingOnEnter }

export function setTaskSignal(taskId: string, key: string, value: any): void {
  if (!_taskSignals.has(taskId)) _taskSignals.set(taskId, {});
  _taskSignals.get(taskId)![key] = value;
}

export function getTaskSignal(taskId: string, key: string): any {
  return _taskSignals.get(taskId)?.[key];
}

export function clearTaskSignal(taskId: string, key: string): void {
  const signals = _taskSignals.get(taskId);
  if (signals) {
    delete signals[key];
    if (Object.keys(signals).length === 0) _taskSignals.delete(taskId);
  }
}

export function clearTaskSignals(taskId: string): void {
  _taskSignals.delete(taskId);
}

// Tasks whose execution wait accepts an agent's completion signal right now.
// recordTaskCompletion only raises 'completed' for these: a completion recorded
// while nothing waits (a manager's update_task, an agent's follow-up comment
// after its run ended) used to stay latched and end the NEXT run of the task the
// moment its prompt was pasted — freeing the agent while its CLI worked on.
const _awaitingCompletion = new Set<string>();

export function setAwaitingCompletion(taskId: string, waiting: boolean): void {
  if (waiting) _awaitingCompletion.add(taskId);
  else _awaitingCompletion.delete(taskId);
}

export function isAwaitingCompletion(taskId: string): boolean {
  return _awaitingCompletion.has(taskId);
}

/** Drop the run-scoped signals of a previous lifecycle (Stop, completion). */
export function clearRunSignals(taskId: string): void {
  clearTaskSignal(taskId, 'stopped');
  clearTaskSignal(taskId, 'completed');
  clearTaskSignal(taskId, 'comment');
}

/** Purge signals for task IDs that no longer exist in the active task set */
export function purgeStaleTaskSignals(activeTaskIds: Set<string>): void {
  for (const taskId of _taskSignals.keys()) {
    if (!activeTaskIds.has(taskId)) {
      _taskSignals.delete(taskId);
    }
  }
}
