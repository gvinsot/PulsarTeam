/**
 * Workflow loop breaker — pure logic, no I/O.
 *
 * A board can send a task round in circles with nobody looking: an agent that
 * cannot work puts the card back in "todo", whose on_enter moves it straight to
 * "in_progress", which runs the agent again. Each lap is a valid transition and
 * a valid decision, so neither the no-decision cap (MAX_DECIDE_NO_DECISION) nor
 * the error path ever fires. On 2027-01-01 a missing GitHub connection kept one
 * task looping that way for 5.5 hours: 1,200 laps, 7,400 LLM calls.
 *
 * The laps are counted from the task's persisted history, not in memory: the
 * count survives a restart and is the same on every replica.
 *
 * Only moves made without a human count, and only recent ones: a board that
 * sends a card back to a column on purpose (code → review → code) takes real
 * time per lap and stays under the limit. Anything a person does to the card (a
 * move, a Stop, a resume after an error) starts the count again.
 */

import type { TaskHistoryEntry } from '../database/tasks.js';

/** Automatic entries into one column tolerated within the window. */
export const MAX_AUTOMATIC_ENTRIES = 5;
export const LOOP_WINDOW_MS = 30 * 60_000;

/** Authors of automatic moves other than agents, which sign with their name. */
const AUTOMATIC_AUTHORS = new Set(['workflow', 'mcp']);

interface LoopCheckOptions {
  /** Names of the known agents: their moves count as automatic. */
  agentNames: ReadonlySet<string>;
  nowMs?: number;
}

/**
 * How many times the task automatically entered `status` within the window,
 * since the last human intervention.
 */
export function countAutomaticEntries(
  history: TaskHistoryEntry[] | null | undefined,
  status: string,
  { agentNames, nowMs = Date.now() }: LoopCheckOptions
): number {
  let entries = 0;
  for (const entry of [...(history || [])].reverse()) {
    const at = Date.parse(entry.at || '');
    if (!Number.isNaN(at) && nowMs - at > LOOP_WINDOW_MS) break;
    if (entry.type === 'stopped') break;
    const isMove = !!entry.from && !!entry.status && entry.from !== entry.status;
    // Error entries name the column they failed in as `from`: not a move.
    if (!isMove || entry.status === 'error') continue;
    const by = entry.by || '';
    const automatic = AUTOMATIC_AUTHORS.has(by) || agentNames.has(by);
    // Leaving "error" is a deliberate recovery, whoever does it.
    if (!automatic || entry.from === 'error') break;
    if (entry.status === status) entries++;
  }
  return entries;
}

/** The error to put on the task when it loops through `status`, else null. */
export function workflowLoopError(
  history: TaskHistoryEntry[] | null | undefined,
  status: string,
  options: LoopCheckOptions
): string | null {
  const entries = countAutomaticEntries(history, status, options);
  if (entries <= MAX_AUTOMATIC_ENTRIES) return null;
  return (
    `Workflow loop stopped: this task entered "${status}" ${entries} times in less than ` +
    `${LOOP_WINDOW_MS / 60_000} minutes without any human action. Read the last comments for ` +
    `what blocks it, fix the cause (or the board workflow), then resume the task.`
  );
}
