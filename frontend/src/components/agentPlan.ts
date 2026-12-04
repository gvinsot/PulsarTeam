// Summary of an agent's plan (todo_write) for the agent card. The plan is only
// shown while it is relevant: it belongs to a task and that task's run reset
// it on start (api agentManager/taskPlan.ts), so an empty list means "no plan".
import type { AgentTaskPlan } from '../types';

export interface AgentPlanSummary {
  done: number;
  total: number;
  /** The step in progress, else the first pending one; null when all done. */
  current: string | null;
  /** Full checklist, one line per step, for the tooltip. */
  checklist: string;
}

const MARK = { done: '✓', in_progress: '▸', pending: '·' } as const;

export function summarizeAgentPlan(
  plan: AgentTaskPlan | null | undefined
): AgentPlanSummary | null {
  const items = Array.isArray(plan?.items) ? plan.items : [];
  if (items.length === 0) return null;
  const current =
    items.find(i => i.status === 'in_progress') ?? items.find(i => i.status === 'pending');
  return {
    done: items.filter(i => i.status === 'done').length,
    total: items.length,
    current: current ? current.content : null,
    checklist: items.map(i => `${MARK[i.status] ?? MARK.pending} ${i.content}`).join('\n'),
  };
}
