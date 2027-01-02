import type { LiveAgent } from './types.js';
import type { AgentManager } from './index.js';
import { throwIfStopped } from './cancellation.js';
// ─── Tools: _processToolCalls ────────────────────────────────────────────────
import { executeTool, type ToolResult } from '../agentTools.js';
import type { TextReader } from '../execution/executionProvider.js';
import { toExecutionToolCall, type NativeToolCall } from '../nativeTools.js';
import { buildRepoCloneUrl } from '../repoUrl.js';
import { saveAgent, updateTaskFields, appendTaskComment, getTaskByIdPrefix } from '../database.js';
import { setTaskSignal, isAwaitingCompletion } from './tasks.js';
import { resolveAgentCurrentTask } from './currentTask.js';
import { checkToolHooks } from '../toolHooks.js';
import { restrictedToolRefusal } from '../security/externalRunProfile.js';
import { getTaskCommitRun, reconcileTaskCommits } from './tools/gitReconcile.js';
import { HANDLERS, appendTaskNote, HandlerCtx } from './tools/handlers.js';
import { toolProgress } from './tools/progress.js';
import { enrichAssignee } from '../taskMutations.js';
import { errorMessage } from '../../lib/errors.js';

/** One result produced by a native tool call (the envelope the chat loop reads). */
interface ToolCallOutput {
  tool?: string;
  args?: unknown;
  success?: boolean;
  error?: string;
  result?: unknown;
  toolCallId?: string;
  durationMs?: number;
  [key: string]: unknown;
}
import {
  planToolBatches,
  mapWithConcurrency,
  READ_CONCURRENCY,
  READ_ONLY_TOOLS,
} from './parallelTools.js';

/** @this {import('./index.js').AgentManager} */
export const toolsMethods = {
  /**
   * Record the completion part of `update_task`: append the agent's summary,
   * link commits, and set the execute-mode completion signal watched by the
   * task loop. Non-execute workflow modes finish through the status move.
   */
  async recordTaskCompletion(
    this: AgentManager,
    agentId: string,
    {
      comment = '',
      explicitTaskId = '',
      commitsArg = '',
      streamCallback = null,
    }: { comment?: string; explicitTaskId?: string; commitsArg?: string; streamCallback?: any } = {}
  ): Promise<{ success: boolean; result: string; isTerminal?: boolean; taskId?: string }> {
    const agent = this.agents.get(agentId);
    if (!agent) {
      console.warn(`⚠️ [UpdateTask] Completion requested for unknown agent ${agentId}`);
      return { success: false, result: `Agent ${agentId} not found.` };
    }

    let inProgressTask: any = null;
    // Nullable because a board-level task carries `agent_id = NULL`.
    let ownerAgentId: string | null = agentId;

    // If explicit taskId provided, look it up directly (DB, by id or unique prefix)
    if (explicitTaskId) {
      const found = await getTaskByIdPrefix(explicitTaskId);
      if (found) {
        inProgressTask = found;
        ownerAgentId = found.agentId;
      }
      if (!inProgressTask) {
        console.warn(
          `⚠️  [UpdateTask] Explicit taskId "${explicitTaskId}" not found, falling back to auto-detect`
        );
      }
    }

    // Auto-detect: the task this agent is running — or, outside a run, the ONE
    // active task assigned to it (see agentManager/currentTask.ts). Guessing
    // among several put summaries and commits on the wrong card.
    if (!inProgressTask) {
      const found = await resolveAgentCurrentTask(this, agentId);
      if (found) {
        inProgressTask = found;
        ownerAgentId = found.agentId;
      }
    }

    if (!inProgressTask) {
      console.log(
        `⚠️ [UpdateTask] Agent "${agent.name}" (${agentId}) requested completion but its current task is unknown or ambiguous — nothing recorded`
      );
      return {
        success: false,
        result:
          'Could not tell which task to complete (no task running for you, and not exactly one active task assigned to you). Pass the task id explicitly.',
      };
    }

    // The completion signal ends an execution wait. Only a wait registered for
    // it (a resume run — setAwaitingCompletion) consumes it: workflow actions end
    // on the status move, and a completion recorded while NOTHING waits (a
    // manager's update_task, an agent's follow-up after its run) used to stay
    // latched and end the next run of the task the moment its prompt was pasted.
    // Commit linking and the summary append happen in EVERY case (see below).
    const fireSignal = isAwaitingCompletion(inProgressTask.id);

    if (fireSignal) {
      setTaskSignal(inProgressTask.id, 'completed', true);
      setTaskSignal(inProgressTask.id, 'comment', comment);
    }

    // Record the completion comment in the task's comment thread (separate
    // from the description). This makes the agent's summary visible on the
    // task itself instead of being only relayed to the leader.
    // stampUpdatedAt=true: no setTaskStatus follows here (unlike update_task).
    const historyBefore = (inProgressTask.history || []).length;
    const newComment =
      comment && comment.trim()
        ? appendTaskNote(inProgressTask, agent.name, comment, true, { authorId: agentId })
        : null;
    const newHistoryEntries = (inProgressTask.history || []).slice(historyBefore);

    // ownerAgentId was captured while resolving inProgressTask above.

    // Link commits if provided (format: "hash:message, hash:message").
    // Explicit associations are accepted in every workflow mode.
    if (commitsArg) {
      const commitEntries = commitsArg
        .split(/,\s*(?=[a-f0-9])/)
        .map((s: string) => s.trim())
        .filter(Boolean);
      for (const entry of commitEntries) {
        const colonIdx = entry.indexOf(':');
        const hash = colonIdx > 0 ? entry.slice(0, colonIdx).trim() : entry.trim();
        const msg = colonIdx > 0 ? entry.slice(colonIdx + 1).trim() : '';
        if (hash && /^[a-f0-9]{7,40}$/.test(hash)) {
          await this.addTaskCommit(ownerAgentId, inProgressTask.id, hash, msg);
          console.log(
            `🔗 [UpdateTask] Linked commit ${hash.slice(0, 7)} to task ${inProgressTask.id}`
          );
        }
      }
    }

    // All automatic attribution uses the same evidence and the exact run/task:
    // the run this process tracks, or — after a restart lost it — the run
    // context persisted on the task, when it is this agent's LIVE run (still
    // claimed by it, and not superseded here by a run on another task: an old
    // record's window would sweep in that other task's commits).
    const commitRun = getTaskCommitRun(this, agentId);
    const persistedRun = inProgressTask.commitRun;
    const runContext =
      commitRun?.taskId === inProgressTask.id
        ? commitRun
        : !commitRun &&
            persistedRun?.executorId === agentId &&
            !persistedRun.endedAt &&
            inProgressTask.actionRunning === true &&
            inProgressTask.actionRunningAgentId === agentId
          ? persistedRun
          : null;
    if (runContext) {
      try {
        await reconcileTaskCommits(this, agentId, inProgressTask.id, {
          baselineHead: runContext.baselineHead,
          startedAt: runContext.startedAt,
          secondaryBaselines: runContext.secondaryBaselines || {},
          label: 'UpdateTask',
        });
      } catch (error: any) {
        console.warn(`⚠️ [UpdateTask] Commit reconcile failed: ${error.message}`);
      }
    }

    const ownerAgent = ownerAgentId ? this.agents.get(ownerAgentId) : null;
    if (ownerAgent) saveAgent(ownerAgent);

    // Persist the new comment (+ its history entry) so it
    // survives a restart and is visible to other clients in real time. Without
    // this, the mutation lives only in memory until the workflow engine later
    // calls setTaskStatus — and if that step is skipped/delayed, the comment
    // would never reach the DB.
    if (newComment) {
      try {
        // Persist only the comment + its history entry: the task snapshot
        // predates commit linking, so saving it wholesale would erase the newly
        // linked commits. The comment is appended atomically.
        await appendTaskComment(inProgressTask.id, newComment);
        // Append only this note's history entries (atomically): rewriting the
        // whole array from the snapshot read above dropped the entries written
        // meanwhile (execution log, linked commits' moves, a stop).
        const updated = await updateTaskFields(inProgressTask.id, {
          historyAppend: newHistoryEntries,
        });
        if (updated) inProgressTask = updated;
      } catch (err: any) {
        console.warn(
          `⚠️ [UpdateTask] Failed to persist appended comment for task ${inProgressTask.id}: ${err?.message || err}`
        );
      }
      const taskPayload: any = enrichAssignee(this, { ...inProgressTask, agentId: ownerAgentId });
      this._emit('task:updated', { agentId: ownerAgentId, task: taskPayload });
    }

    console.log(
      `✅ [UpdateTask] Agent "${agent.name}" recorded completion for task ${inProgressTask.id} (status="${inProgressTask.status}", assignee="${inProgressTask.assignee || 'none'}"): "${comment.slice(0, 120)}"`
    );
    if (streamCallback) {
      streamCallback(`\n✅ Task updated: ${comment.slice(0, 200)}\n`);
    }
    return {
      success: true,
      result: `Task "${inProgressTask.text.slice(0, 80)}" completion recorded. Comment: ${comment}`,
      isTerminal: true,
      taskId: inProgressTask.id,
    };
  },

  async _processToolCalls(
    this: AgentManager,
    agentId: string,
    nativeToolCalls: NativeToolCall[],
    streamCallback: any,
    depth: number = 0,
    signal?: AbortSignal,
    inFlightTrace: unknown[] = []
  ): Promise<any[]> {
    throwIfStopped(signal);
    const agent = this.agents.get(agentId);
    if (!agent) return [];

    const toolCalls = nativeToolCalls.map(toExecutionToolCall);

    // Dedup: per-invocation flags for idempotent tools (set by the handlers
    // before their first await — see handlers.ts). Lives once across the loop.
    const dedup: Record<string, boolean> = {};

    console.log(
      `\n🔧 [Tools] Received ${toolCalls.length} native call(s) from "${agent.name}" (depth=${depth})`
    );

    if (toolCalls.length === 0) {
      return [];
    }

    console.log(
      `🔧 Agent ${agent.name} executing ${toolCalls.length} tool(s) (project=${agent.project || 'none'}, execution=${this.executionManager ? (this.executionManager.hasEnvironment(agentId) ? 'ready' : 'not-initialized') : 'no-manager'})`
    );

    if (this.executionManager) {
      try {
        // Bind agent to the correct execution provider based on runner field or LLM config
        const llmCfg = this.resolveLlmConfig(agent);
        const providerType = agent.runner || (llmCfg.managesContext ? 'claudecode' : 'sandbox');
        const { getGitHubCredentialsForAgent } = await import('../../routes/github.js');
        const gitCreds = await getGitHubCredentialsForAgent(agentId, agent.boardId || null);
        throwIfStopped(signal);
        const llmConfigForRunner = agent.llmConfigId || llmCfg.reasoningEffort ? llmCfg : null;
        this.executionManager.bindAgent(agentId, providerType, {
          ownerId: agent.ownerId || null,
          gitCredentials: gitCreds,
          permissions: agent.permissions || null,
          llmConfig: llmConfigForRunner,
        });

        if (agent.project) {
          const gitUrl = buildRepoCloneUrl(agent.project);
          if (gitUrl) {
            await this.executionManager.ensureProject(agentId, agent.project, gitUrl, gitCreds);
          } else {
            console.warn(
              `⚠️  [Execution] No git URL derived from agent.project "${agent.project}" — expected "owner/repo" format`
            );
          }
        } else {
          await this.executionManager.ensureProject(agentId);
          // No project pinned → /projects/ensure won't ship git_credentials.
          // Push them via /credentials/git so the runner still gets
          // ~/.git-credentials + GITHUB_TOKEN exposed to the CLI subprocess.
          if (gitCreds?.token && this.executionManager.installGitCredentials) {
            await this.executionManager.installGitCredentials(agentId, gitCreds);
          }
        }
        console.log(
          `📦 [Execution] After ensureProject: hasEnvironment=${this.executionManager.hasEnvironment(agentId)}, provider=${providerType}`
        );
      } catch (err: any) {
        throwIfStopped(signal);
        console.error(
          `⚠️  [Execution] Failed to ensure environment for ${agent.name}:`,
          err.message
        );
      }
    }

    const results: any[] = [];
    // Consecutive read-only calls run concurrently (capped); anything else is a
    // barrier and runs alone, in order. Results keep the calls' order.
    for (const batch of planToolBatches(toolCalls)) {
      throwIfStopped(signal);
      // Share a reader only within this barrier. Calls reach it individually
      // after profile, hook, project and path checks.
      const textReader =
        batch.parallel && batch.calls.some(c => c.tool === 'read_file')
          ? this.executionManager?.createTextReader?.(agentId)
          : undefined;
      const runOne = (call: (typeof toolCalls)[number]) =>
        toolsMethods._executeToolCall.call(
          this,
          { agent, agentId, call, streamCallback, dedup, depth, inFlightTrace, signal, textReader },
          results
        );
      const batchResults = batch.parallel
        ? await mapWithConcurrency(batch.calls, READ_CONCURRENCY, runOne)
        : [await runOne(batch.calls[0])];
      for (const out of batchResults) results.push(...out);
      // A terminal handler runs alone. Never dispatch a later write or
      // second decision after the task has already been handed off.
      if (batchResults.some(out => out.some(result => result.isTerminal))) break;
    }

    return results;
  },

  /** Run ONE native tool call and return the result(s) it produced, stamped
   *  with its toolCallId and wall time. `priorResults` = results of the calls
   *  before it in the turn (read by handlers, e.g. update_task's completion
   *  check); never mutated here. */
  async _executeToolCall(
    this: AgentManager,
    {
      agent,
      agentId,
      call,
      streamCallback,
      dedup,
      depth,
      inFlightTrace,
      signal,
      textReader,
    }: {
      agent: LiveAgent;
      agentId: string;
      call: ReturnType<typeof toExecutionToolCall>;
      streamCallback: ((chunk: string) => void) | null | undefined;
      dedup: Record<string, boolean>;
      depth: number;
      inFlightTrace: unknown[];
      signal?: AbortSignal;
      textReader?: TextReader;
    },
    priorResults: unknown[]
  ): Promise<ToolCallOutput[]> {
    const out: ToolCallOutput[] = [];
    throwIfStopped(signal);
    // Wall time of this call, stamped on its result(s) for the loop metrics
    // (loopMetrics.ts). Not sent to the model.
    const callStartedAt = Date.now();
    try {
      if (call.error) {
        out.push({ tool: call.tool, args: call.args, success: false, error: call.error });
        return out;
      }
      // Per-tool handler table (handlers.ts). A handler returns the result
      // object to push, or null to push nothing (in-response dedup early-outs).
      // Tools without a handler (read_file/write_file/edit_file/append_file/search_files/glob/
      // run_command + the list_dir cache pre-check) fall through to the generic
      // executeTool path below.
      // Restricted profile of an external task (security/externalRunProfile.ts):
      // checked BEFORE the handler table, because mcp_call, ask_agent and
      // update_task are handlers and would otherwise never reach the hooks.
      const profileRefusal = restrictedToolRefusal(agent, call.tool, call.args || []);
      if (profileRefusal) {
        console.log(`🛡️ [SecurityProfile] Blocked ${call.tool} for agent "${agent.name}"`);
        out.push({ tool: call.tool, args: call.args, success: false, error: profileRefusal });
        if (streamCallback) {
          streamCallback(`\n✗ ${call.tool} — blocked by the external-task security profile\n`);
        }
        return out;
      }

      const handler = HANDLERS[call.tool];
      if (handler) {
        const ctx: HandlerCtx = {
          mgr: this,
          agent,
          agentId,
          call,
          streamCallback,
          dedup,
          depth,
          inFlightTrace,
          batchResults: priorResults,
        };
        const r = await handler(ctx);
        throwIfStopped(signal);
        if (r) out.push(r);
        return out;
      }

      try {
        const toolLabels: Record<string, (a: string[]) => string> = {
          write_file: a => `Writing ${a[0] || ''}`,
          edit_file: a => `Editing ${a[0] || ''}`,
          append_file: a => `Appending to ${a[0] || ''}`,
          read_file: a => `Reading ${a[0] || ''}`,
          list_dir: a => `Listing ${a[0] || '.'}`,
          search_files: a => `Searching ${a[0] || '*'} for "${a[1] || ''}"`,
          glob: a => `Finding files ${a[0] || ''}${a[1] ? ` in ${a[1]}` : ''}`,
          run_command: a => `Running: ${(a[0] || '').slice(0, 80)}`,
          read_output: a => `Reading output of ${a[0] || ''}`,
          kill: a => `Stopping ${a[0] || ''}`,
        };
        const labelFn = toolLabels[call.tool];
        const toolLabel = labelFn ? labelFn(call.args) : call.tool;
        agent.currentThinking = toolLabel;
        this._emit('agent:thinking', { agentId, thinking: agent.currentThinking });

        this._emit('agent:tool:start', {
          agentId,
          agentName: agent.name,
          project: agent.project || null,
          tool: call.tool,
          args: call.args,
        });

        // ── Tool Hooks: pre-execution check ──
        const hookResult = checkToolHooks(agent.toolHooks, call.tool, call.args);
        if (!hookResult.allowed) {
          console.log(
            `🛡️ [ToolHook] Blocked ${call.tool} for agent "${agent.name}": ${hookResult.message}`
          );
          out.push({
            tool: call.tool,
            args: call.args,
            success: false,
            error: hookResult.message,
          });
          if (streamCallback) {
            streamCallback(`\n✗ ${call.tool} — blocked by security rule\n`);
          }
          return out;
        }
        if (hookResult.matchedRule && hookResult.message) {
          console.log(`🛡️ ${hookResult.message}`);
        }

        // Check the current hooks even on a cache hit. The same agent can
        // switch repositories between two list_dir calls.
        const listKey =
          call.tool === 'list_dir' ? JSON.stringify([agent.project, call.args[0] || '.']) : null;
        const cached = listKey && agent._lastListDirCache?.[listKey];
        const cachedResult = cached && Date.now() - cached.at < 30000 ? cached.result : undefined;
        const cacheHit = typeof cachedResult === 'string';
        // Even a command that fails can have changed the working tree.
        if (!READ_ONLY_TOOLS.has(call.tool)) delete agent._lastListDirCache;

        const commandCommitRun = getTaskCommitRun(this, agentId);
        const result: ToolResult = cacheHit
          ? { success: true, result: cachedResult }
          : await executeTool(
              call.tool,
              call.args,
              agent.project,
              this.executionManager,
              agentId,
              textReader
            );

        throwIfStopped(signal);
        // Schedule code index re-indexation for file modifications
        if (
          result.success &&
          (call.tool === 'write_file' ||
            call.tool === 'edit_file' ||
            call.tool === 'append_file') &&
          agent.project
        ) {
          // Only write_file knows the full new content; edit_file and
          // append_file let the indexer read the file back.
          const filePath = result.meta?.path || call.args[0];
          const content = call.tool === 'write_file' ? call.args[1] : undefined;
          if (filePath) {
            this.scheduleCodeIndexUpdate(agent.project, filePath, content);
          }
        }

        // A failed command may still have created commits (commit && push).
        // Never associate push tips or terminal text with a guessed task.
        if (call.tool === 'run_command' && commandCommitRun && /\bgit\b/.test(call.args[0] || '')) {
          try {
            await reconcileTaskCommits(this, agentId, commandCommitRun.taskId, {
              ...commandCommitRun,
              label: 'RunCommand',
            });
          } catch (error: unknown) {
            console.warn(`⚠️ [Commit] Command reconcile failed: ${errorMessage(error)}`);
          }
        }

        out.push({ tool: call.tool, args: call.args, ...result });

        // Cache list_dir results for cross-turn dedup
        if (listKey && !cacheHit && result.success) {
          if (!agent._lastListDirCache) agent._lastListDirCache = {};
          agent._lastListDirCache[listKey] = {
            result: result.result,
            at: Date.now(),
          };
        }

        streamCallback?.(toolProgress(result.success, toolLabel));

        if (result.success) {
          this._emit('agent:tool:result', {
            agentId,
            agentName: agent.name,
            project: agent.project || null,
            tool: call.tool,
            args: call.args,
            success: true,
            // Optional chain, not an assertion: `result` is declared optional on
            // ToolResult because the failure branch may omit it.
            preview: result.result?.slice(0, 300),
          });
        } else {
          console.warn(
            `⚠️  [Tool Error] Agent "${agent.name}" — ${call.tool}(${(call.args[0] || '').slice(0, 80)}): ${result.error}`
          );

          this._emit('agent:tool:error', {
            agentId,
            agentName: agent.name,
            project: agent.project || null,
            tool: call.tool,
            args: call.args,
            error: result.error || 'Unknown error',
            output: result.result || null,
            timestamp: new Date().toISOString(),
          });

          if (streamCallback) {
            const outputSnippet = result.result
              ? `\n\`\`\`\n${result.result.slice(0, 500)}\n\`\`\``
              : '';
            streamCallback(
              `\n\n⚠️ **Tool error** \`${call.tool}(${(call.args[0] || '').slice(0, 100)})\`: ${result.error}${outputSnippet}\n`
            );
          }
        }
      } catch (err: any) {
        throwIfStopped(signal);
        console.error(`❌ [Tool Crash] Agent "${agent.name}" — ${call.tool}: ${err.message}`);

        out.push({
          tool: call.tool,
          args: call.args,
          success: false,
          error: err.message,
        });

        this._emit('agent:tool:error', {
          agentId,
          agentName: agent.name,
          project: agent.project || null,
          tool: call.tool,
          args: call.args,
          error: err.message,
          timestamp: new Date().toISOString(),
        });

        if (streamCallback) {
          streamCallback(
            `\n\n❌ **Tool crashed** \`${call.tool}(${(call.args[0] || '').slice(0, 100)})\`: ${err.message}\n`
          );
        }
      }
    } finally {
      const durationMs = Date.now() - callStartedAt;
      for (const result of out) {
        result.toolCallId = call.id;
        result.durationMs = durationMs;
      }
    }
    return out;
  },
};
