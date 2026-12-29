import type { Task } from '../database/tasks.js';
import type { AgentManager } from './index.js';
// ─── Workflow: _evaluateCondition, agentHasActiveTask, _checkAutoRefine,
//     _validTransition, _recheckConditionalTransitions ─────────────────────────
//
// Refactored: delegates to the new workflow/ module for all transition logic.
// This file now contains thin wrappers that call into WorkflowEngine.
//
import { hasActiveTask } from '../database.js';
import {
  processColumnEntry,
  recheckPendingTransitions,
  isValidTransition,
  evaluateCondition as _evalCond,
  columnExists,
} from '../workflow/index.js';
import { hasIdleAgentWithRole } from '../workflow/agentSelector.js';

/** @this {import('./index.js').AgentManager} */
export const workflowMethods = {
  /**
   * Evaluate a single workflow condition.
   * Delegates to the pure-logic evaluator in TaskStateMachine.
   */
  _evaluateCondition(this: AgentManager, cond: any, task: Task): boolean {
    // Special case: idle_agent_available needs access to agent list
    if (cond.field === 'idle_agent_available') {
      const role = cond.value;
      const found = hasIdleAgentWithRole(this.agents, role, task?.boardId || null);
      const result = cond.operator === 'neq' ? !found : found;
      if (result) console.log(`[Workflow] Condition: idle_agent_available role="${role}" => true`);
      return result;
    }
    return _evalCond(cond, task, (agentId: string) => this.agents.get(agentId));
  },

  /** True if the agent has an active task it executes — as assignee, or as owner
   * of an unassigned task. DB-backed (the single source of truth); replaces the
   * old cross-agent in-memory scan. */
  async agentHasActiveTask(
    this: AgentManager,
    agentId: string,
    excludeTaskId: string | null = null
  ): Promise<boolean> {
    return hasActiveTask(agentId, excludeTaskId);
  },

  _validTransition(this: AgentManager, t: any): boolean {
    return isValidTransition(t);
  },

  _columnExists(this: AgentManager, workflow: any, columnId: string): boolean {
    return columnExists(workflow, columnId);
  },

  /**
   * Main entry point when a task enters a column.
   * Delegates to WorkflowEngine.processColumnEntry.
   */
  _checkAutoRefine(
    this: AgentManager,
    task: any,
    { by = null }: { by?: string | null } = {}
  ): void {
    console.log(
      `[Workflow] _checkAutoRefine: status="${task.status}" task="${task.id}" "${(task.title || task.text || '').slice(0, 60)}" by="${by || 'unknown'}"`
    );

    if (task.status === 'error') {
      console.log(`[Workflow] _checkAutoRefine: skipping — error status`);
      return;
    }

    // Fire-and-forget: processColumnEntry is async
    processColumnEntry(task, this, { by }).catch((err: any) =>
      console.error(`[Workflow] processColumnEntry failed:`, err.message)
    );
  },

  /**
   * Periodic recheck of conditional transitions and on_enter retries.
   * Delegates to WorkflowEngine.recheckPendingTransitions.
   */
  _recheckConditionalTransitions(this: AgentManager): void {
    recheckPendingTransitions(this).catch((err: any) =>
      console.error(`[Workflow] recheckPendingTransitions failed:`, err.message)
    );
  },
};
