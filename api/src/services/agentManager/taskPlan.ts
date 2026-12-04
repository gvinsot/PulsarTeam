// ─── Persistent per-task plan (todo_write) ───────────────────────────────────
//
// ADR docs/adr-sandbox-agentic-loop-2026-11-06.md, Lot 3 §10 (P10). On long
// tasks the native loop had no explicit plan: after a compaction or a
// [SYSTEM REMINDER] the model drifted or redid finished work. The agent now
// writes its plan with the native `todo_write` tool and the plan is re-injected
// into the system prompt on every turn of the task.
//
// Design:
// - ONE slot on the agent (`agent.taskPlan`), keyed by the task it was written
//   for. It is persisted with the agent (saveAgent stores the whole object in
//   `agents.data`), so it survives a restart.
// - The plan is never stored in conversationHistory: pruning and compaction
//   cannot drop or summarise it. It lives in the system prompt, which is
//   rebuilt from `agent.taskPlan` on every sendMessage.
// - The plan is only shown when its key matches the task being executed now.
//   The next task therefore starts with an empty plan, without having to find
//   every place a task can end; the next todo_write overwrites the stale slot.
//   Outside any task (direct chat) the key is `null`, so a chat plan never
//   leaks into a task and vice versa.
import { getActiveTaskForExecutor, getTaskByActionRunningAgent } from '../database.js';

export const TASK_PLAN_STATUSES = ['pending', 'in_progress', 'done'] as const;
export type TaskPlanStatus = (typeof TASK_PLAN_STATUSES)[number];

export interface TaskPlanItem {
  content: string;
  status: TaskPlanStatus;
}

export interface TaskPlan {
  /** Task the plan belongs to; null = written outside any task (chat). */
  taskId: string | null;
  items: TaskPlanItem[];
  updatedAt: string;
}

export const TASK_PLAN_MAX_ITEMS = 50;
export const TASK_PLAN_ITEM_MAX_CHARS = 500;

/** Spellings models commonly use for the three statuses (Claude's TodoWrite
 * says "completed", others "in-progress" / "todo"). */
const STATUS_ALIASES: Record<string, TaskPlanStatus> = {
  pending: 'pending',
  todo: 'pending',
  not_started: 'pending',
  in_progress: 'in_progress',
  'in-progress': 'in_progress',
  inprogress: 'in_progress',
  doing: 'in_progress',
  active: 'in_progress',
  done: 'done',
  completed: 'done',
  complete: 'done',
  finished: 'done',
};

/**
 * Validate the raw `items` argument of todo_write. Returns the normalised list
 * or a message the model can act on. An empty array is valid: it clears the
 * plan.
 */
export function normalizeTodoItems(
  raw: unknown
): { ok: true; items: TaskPlanItem[] } | { ok: false; error: string } {
  let value = raw;
  // Some providers hand nested arrays over as a JSON string.
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return { ok: false, error: '`items` must be an array of {content, status} objects.' };
    }
  }
  if (!Array.isArray(value)) {
    return { ok: false, error: '`items` must be an array of {content, status} objects.' };
  }
  if (value.length > TASK_PLAN_MAX_ITEMS) {
    return {
      ok: false,
      error: `Too many items (${value.length}); keep the plan under ${TASK_PLAN_MAX_ITEMS} steps.`,
    };
  }
  const items: TaskPlanItem[] = [];
  for (const [index, entry] of value.entries()) {
    if (!entry || typeof entry !== 'object') {
      return { ok: false, error: `Item ${index + 1} must be an object {content, status}.` };
    }
    const record = entry as Record<string, unknown>;
    const content = typeof record.content === 'string' ? record.content.trim() : '';
    if (!content) {
      return { ok: false, error: `Item ${index + 1} has an empty "content".` };
    }
    const rawStatus = typeof record.status === 'string' ? record.status.trim().toLowerCase() : '';
    const status = rawStatus ? STATUS_ALIASES[rawStatus] : 'pending';
    if (!status) {
      return {
        ok: false,
        error: `Item ${index + 1} has an invalid status "${String(record.status)}" (use pending, in_progress or done).`,
      };
    }
    items.push({ content: content.slice(0, TASK_PLAN_ITEM_MAX_CHARS), status });
  }
  return { ok: true, items };
}

/** The plan to show for `activeTaskId`, or [] when the stored plan belongs to
 * another task (or to chat while a task runs, and the reverse). */
export function currentTaskPlan(
  agent: { taskPlan?: unknown },
  activeTaskId: string | null | undefined
): TaskPlanItem[] {
  const plan = agent.taskPlan as TaskPlan | null | undefined;
  if (!plan || !Array.isArray(plan.items)) return [];
  return (plan.taskId ?? null) === (activeTaskId ?? null) ? plan.items : [];
}

/** Replace the agent's plan (the whole list, as todo_write specifies). */
export function setTaskPlan(
  agent: { taskPlan?: unknown },
  taskId: string | null,
  items: TaskPlanItem[]
): TaskPlan {
  const plan: TaskPlan = { taskId, items, updatedAt: new Date().toISOString() };
  agent.taskPlan = plan;
  return plan;
}

/** Drop a plan that belongs to another task than `taskId`. Returns true when
 * something was removed (the caller persists and notifies). */
export function clearStaleTaskPlan(agent: { taskPlan?: unknown }, taskId: string): boolean {
  const plan = agent.taskPlan as TaskPlan | null | undefined;
  if (!plan || plan.taskId === taskId) return false;
  delete agent.taskPlan;
  return true;
}

/** "2/5 done, next: <step>" — the short form used by reminders. */
export function taskPlanProgress(items: TaskPlanItem[]): string {
  const done = items.filter(i => i.status === 'done').length;
  const current =
    items.find(i => i.status === 'in_progress') ?? items.find(i => i.status === 'pending');
  return `${done}/${items.length} done${current ? `, next: ${current.content}` : ''}`;
}

/**
 * The plan paragraph of a [SYSTEM REMINDER] (tasks.ts) — '' when the agent has
 * no plan for this task. The full list is already in the system prompt; the
 * reminder points the model at it and names the step to resume.
 */
export function taskPlanReminder(agent: { taskPlan?: unknown }, taskId: string): string {
  const items = currentTaskPlan(agent, taskId);
  if (items.length === 0) return '';
  return `\n\nYour plan (see "Current Plan" in your system prompt): ${taskPlanProgress(items)}. Resume from there, do not redo steps marked done, and keep the plan updated with todo_write.`;
}

/**
 * The task an agent is executing right now, as the native chat loop resolves
 * it (`_assembleMessages`): its started active task, else the task whose action
 * it runs. todo_write keys the plan with the same resolution so that writing
 * and reading always agree.
 */
export async function resolveExecutingTaskId(agentId: string): Promise<string | null> {
  const active = await getActiveTaskForExecutor(agentId);
  if (active) return active.id;
  const running = await getTaskByActionRunningAgent(agentId);
  return running && running.startedAt ? running.id : null;
}
