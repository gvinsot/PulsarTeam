import type { AgentManager } from './index.js';
// ─── Action Logs & Execution Log ────────────────────────────────────────────
import { v4 as uuidv4 } from 'uuid';
import { saveAgent, updateTaskFields, getTaskById, getTasksByAssignee } from '../database.js';
import { isCliRunner } from '../runners.js';

// Accept only fixed diagnostics from the runner. A legacy/mixed-version runner
// can return an older task's ordinary confidential prose, which credential
// redaction cannot detect. Shared terminal text has no execution provenance.
export const TERMINAL_HISTORY_UNVERIFIED_NOTICE =
  '[terminal capture omitted: a shared terminal can replay earlier tasks; execution isolation could not be established]';
const TERMINAL_HISTORY_NOTICES = new Set([
  TERMINAL_HISTORY_UNVERIFIED_NOTICE,
  '[terminal capture omitted: initial pane capture failed; execution isolation could not be established]',
  '[terminal capture omitted: no execution boundary was recorded for this run, so output from earlier tasks could not be excluded]',
]);

/** @this {import('./index.js').AgentManager} */
export const actionLogsMethods = {
  async addActionLog(
    this: AgentManager,
    agentId: string,
    type: string,
    message: string,
    errorDetail: any = null
  ): Promise<any> {
    const agent = this.agents.get(agentId);
    if (!agent) return null;

    const now = new Date();

    if (agent.actionLogs.length > 0) {
      const lastLog = agent.actionLogs[agent.actionLogs.length - 1];
      if (!lastLog.durationMs) {
        lastLog.durationMs = now.getTime() - new Date(lastLog.timestamp).getTime();
      }
    }

    const entry: any = {
      id: uuidv4(),
      type,
      message,
      error: errorDetail,
      taskId: null,
      taskTitle: null,
      timestamp: now.toISOString(),
    };

    agent.actionLogs.push(entry);
    if (agent.actionLogs.length > 200) {
      agent.actionLogs = agent.actionLogs.slice(-200);
    }

    // Push + persist + emit synchronously (before the first await) so callers
    // that don't await — e.g. setStatus, which flushes right after — observe the
    // entry immediately.
    saveAgent(agent);
    this._emit('agent:updated', this._sanitize(agent));

    // Best-effort: attach the agent's current active task (assignee = agent, or
    // its own unassigned task). DB-sourced now that there is no in-memory store;
    // patch the entry + re-emit only when one is found.
    try {
      const active = (await getTasksByAssignee(agentId)).find(t =>
        this._isActiveTaskStatus(t.status)
      );
      if (active && !entry.taskId) {
        entry.taskId = active.id;
        entry.taskTitle = active.text?.slice(0, 200) || null;
        saveAgent(agent);
        this._emit('agent:updated', this._sanitize(agent));
      }
    } catch {
      /* best-effort task linkage */
    }

    return entry;
  },

  clearActionLogs(this: AgentManager, agentId: string): boolean {
    const agent = this.agents.get(agentId);
    if (!agent) return false;
    agent.actionLogs = [];
    saveAgent(agent);
    this._emit('agent:updated', this._sanitize(agent));
    return true;
  },

  async _saveExecutionLog(
    this: AgentManager,
    _creatorAgentId: string | null,
    taskId: string,
    executorId: string,
    startMsgIdx: number,
    startedAt: string,
    success: boolean = true,
    actionMode: string = 'decide',
    options: { prompt?: string | null } = {}
  ): Promise<void> {
    const executor = this.agents.get(executorId);
    if (!executor) return;

    let task = await getTaskById(taskId);
    if (!task) return;

    const rawMessages = (executor.conversationHistory || []).slice(startMsgIdx);

    const executionMessages = rawMessages.map(m => {
      const entry: any = {
        role: m.role,
        content: m.content || '',
        timestamp: m.timestamp,
      };
      if (m.type) entry.type = m.type;
      if (m.toolResults) entry.toolResults = m.toolResults;
      return entry;
    });

    // CLI runs bypass sendMessage, so their conversation history stays empty.
    // Prefer the completion notes recorded by update_task during this run.
    let terminalOutput: string | undefined;
    if (isCliRunner(executor) && executionMessages.length === 0 && startedAt) {
      for (const entry of task.history || []) {
        if (
          entry.type === 'edit' &&
          entry.field === 'text' &&
          entry.oldValue === null &&
          entry.by === executor.name &&
          entry.at &&
          entry.at >= startedAt &&
          typeof entry.newValue === 'string' &&
          entry.newValue.trim()
        ) {
          executionMessages.push({
            role: 'assistant',
            content: entry.newValue,
            timestamp: entry.at,
          });
        }
      }
      if (executionMessages.length === 0) {
        terminalOutput = TERMINAL_HISTORY_UNVERIFIED_NOTICE;
        try {
          const captured = await this.executionManager?.getTerminalOutput?.(executorId);
          if (typeof captured === 'string' && TERMINAL_HISTORY_NOTICES.has(captured)) {
            terminalOutput = captured;
          }
        } catch {
          // Preserve the safe diagnostic even if the runner is unavailable.
        }
      }

      // The CLI's own prompt never lands in conversationHistory either, so
      // without this the entry shows an answer with no question. Prepended (not
      // appended) so the detail modal reads it as the "Input sent to agent"
      // block, and added AFTER the branches above so it can't make an empty run
      // look non-empty and skip the terminal capture.
      if (options.prompt) {
        executionMessages.unshift({
          role: 'user',
          content: options.prompt,
          timestamp: startedAt,
        });
      }
    }

    // The terminal request can take time; preserve intervening task updates.
    task = await getTaskById(taskId);
    if (!task) return;

    // Appended atomically: rewriting the array from the read above dropped the
    // entries written while the terminal request ran.
    const updated = await updateTaskFields(taskId, {
      historyAppend: [
        {
          type: 'execution',
          mode: actionMode,
          at: new Date().toISOString(),
          by: executor.name,
          startedAt,
          success,
          messages: executionMessages,
          ...(terminalOutput ? { terminalOutput } : {}),
        },
      ],
    });
    if (!updated) return;
    this._emit('task:updated', {
      agentId: updated.agentId,
      task: updated,
    });
  },
};
