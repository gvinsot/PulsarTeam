import type { LiveAgent } from './types.js';
import type { AgentManager } from './index.js';
// ─── Compaction: thresholds, token helpers, history compaction, context switch ─
import { createProvider } from '../llmProviders.js';
import { saveAgent } from '../database.js';
import { truncateMiddle } from '../../lib/truncateMiddle.js';
import { capStoredTraceEntry, historyToolDigests } from './toolTraceDigest.js';

/** Digest lines of one message's tool trace kept in the LLM summary input. */
const SUMMARY_DIGESTS_PER_MESSAGE = 30;
/** Most recent digest lines listed in a mechanical summary. */
const MECHANICAL_RECENT_DIGESTS = 12;

/** A provider SDK error: HTTP status when the request reached the server. */
export type LlmRequestError = Error & { status?: number; cause?: unknown };

/** @this {import('./index.js').AgentManager} */
export const compactionMethods = {
  /**
   * Compute dynamic compaction thresholds based on context window size.
   */
  _compactionThresholds(
    this: AgentManager,
    contextLimit: number
  ): { maxRecent: number; compactTrigger: number; compactReset: number; safetyRatio: number } {
    if (contextLimit >= 200000) {
      return { maxRecent: 80, compactTrigger: 110, compactReset: 90, safetyRatio: 0.8 };
    } else if (contextLimit >= 128000) {
      return { maxRecent: 40, compactTrigger: 55, compactReset: 45, safetyRatio: 0.8 };
    } else if (contextLimit >= 32000) {
      return { maxRecent: 16, compactTrigger: 24, compactReset: 20, safetyRatio: 0.75 };
    } else {
      return { maxRecent: 10, compactTrigger: 15, compactReset: 12, safetyRatio: 0.75 };
    }
  },

  /**
   * Rough token estimation (~3 chars per token).
   */
  _estimateTokens(this: AgentManager, messages: any[]): number {
    let chars = 0;
    for (const m of messages) {
      chars += (m.content || '').length;
      // Replayed tool calls (Lot 2) carry their arguments outside `content`.
      if (Array.isArray(m.toolCalls) && m.toolCalls.length > 0) {
        chars += JSON.stringify(m.toolCalls).length;
      }
    }
    return Math.ceil(chars / 3.0);
  },

  /**
   * Compute a safe maxTokens value that won't exceed the model's context window.
   */
  _safeMaxTokens(
    this: AgentManager,
    messages: any[],
    agent: LiveAgent,
    llmConfig: any = null,
    schemaTokens = 0
  ): number {
    const contextLength = llmConfig?.contextLength || agent.contextLength || 131072;
    const desiredMaxTokens = llmConfig?.maxTokens || agent.maxTokens || 4096;
    const estimatedInput = this._estimateTokens(messages) + schemaTokens;
    const safetyMargin = Math.ceil(contextLength * 0.15);
    const available = contextLength - estimatedInput - safetyMargin;
    if (available < desiredMaxTokens) {
      const capped = Math.max(1024, available);
      if (capped !== desiredMaxTokens) {
        console.log(
          `⚠️  [TokenCap] "${agent.name}": capping maxTokens from ${desiredMaxTokens} to ${capped} (input ~${estimatedInput}, context ${contextLength})`
        );
      }
      return capped;
    }
    return desiredMaxTokens;
  },

  /** Give a provider 4xx the context it lacks. Some providers reject an
   * over-full request with a bare "400 status code (no body)", which matches
   * no context keyword: near the window it is reported as a context error (so
   * reactive compaction applies), otherwise with the request size attached. */
  _classifyLlmRequestError(
    this: { _isContextExceededError(errMsg: string): boolean },
    err: LlmRequestError,
    estimatedInput: number,
    maxTokens: number,
    contextLength: number
  ): LlmRequestError {
    const status = err?.status;
    if (typeof status !== 'number' || status < 400 || status >= 500) return err;
    if ([401, 403, 408, 429].includes(status) || this._isContextExceededError(err.message)) {
      return err;
    }
    const nearWindow = estimatedInput + maxTokens >= contextLength * 0.75;
    const detail = `HTTP ${status} for ~${estimatedInput} input + ${maxTokens} output tokens (context ${contextLength})`;
    const message = nearWindow
      ? `LLM request rejected, context window likely exceeded — ${detail}: ${err.message}`
      : `LLM request rejected — ${detail}: ${err.message}`;
    return Object.assign(new Error(message), { status, cause: err });
  },

  _isContextExceededError(this: AgentManager, errMsg: string): boolean {
    const lower = (errMsg || '').toLowerCase();
    return [
      'context length',
      'context_length',
      'num_ctx',
      'context window',
      'too long',
      'maximum context',
      'exceeds',
      'token limit',
      'kv cache full',
      'prompt is too long',
      'input too long',
      'context_length_exceeded',
    ].some(kw => lower.includes(kw));
  },

  _parseRateLimitReset(
    this: AgentManager,
    text: string
  ): { retryAt: number; resetLabel: string } | null {
    if (!text) return null;
    const match = text.match(
      /(?:hit your limit|rate.limit|limit.reached)[\s\S]*?resets?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*(?:\(([^)]+)\))?/i
    );
    if (!match) return null;

    let hours = parseInt(match[1], 10);
    const minutes = match[2] ? parseInt(match[2], 10) : 0;
    const ampm = match[3].toLowerCase();
    const tz = match[4] || 'Europe/Paris';

    if (ampm === 'pm' && hours !== 12) hours += 12;
    if (ampm === 'am' && hours === 12) hours = 0;

    const now = new Date();
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    const todayStr = formatter.format(now);
    const resetStr = `${todayStr}T${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:00`;

    const resetInTz = new Date(resetStr);
    const utcDate = new Date(resetInTz.toLocaleString('en-US', { timeZone: 'UTC' }));
    const tzDate = new Date(resetInTz.toLocaleString('en-US', { timeZone: tz }));
    const offsetMs = (utcDate as any) - (tzDate as any);
    let resetUtc = new Date(resetInTz.getTime() + offsetMs);

    if (resetUtc.getTime() <= now.getTime()) {
      resetUtc = new Date(resetUtc.getTime() + 24 * 60 * 60 * 1000);
    }

    const retryAt = resetUtc.getTime() + 5 * 60 * 1000;
    const resetLabel = `${match[1]}${match[2] ? ':' + match[2] : ''}${ampm} (${tz})`;

    console.log(
      `🕐 [Rate Limit] Parsed reset: ${resetLabel} → retry at ${new Date(retryAt).toISOString()}`
    );
    return { retryAt, resetLabel };
  },

  /**
   * Truncate individual messages so total estimated tokens fits within context limit.
   */
  _truncateMessagesToFit(
    this: AgentManager,
    messages: any[],
    contextLimit: number,
    reserveOutputTokens: number = 1024
  ): boolean {
    // Same 15% margin as _safeMaxTokens: with a smaller one, a truncated
    // context still leaves _safeMaxTokens below the reserve and the request
    // goes out at the 1024-token floor.
    const target = contextLimit - reserveOutputTokens - Math.ceil(contextLimit * 0.15);
    let estimated = this._estimateTokens(messages);
    if (estimated <= target) return false;

    const MIN_CONTENT = 500;

    const candidates = messages
      .map((m, i) => ({ index: i, len: (m.content || '').length }))
      .filter(c => c.index > 0 && c.len > MIN_CONTENT)
      .sort((a, b) => b.len - a.len);

    let truncated = false;
    for (const c of candidates) {
      if (estimated <= target) break;
      const msg = messages[c.index];
      const content = msg.content || '';
      const excessTokens = estimated - target;
      const excessChars = excessTokens * 3;
      const newLen = Math.max(MIN_CONTENT, content.length - excessChars);
      if (newLen < content.length) {
        msg.content =
          msg.role === 'tool'
            ? truncateMiddle(content, newLen, Math.floor(newLen * 0.3))
            : content.slice(0, newLen) +
              `\n\n... [truncated from ${content.length} to ${newLen} chars to fit context window]`;
        estimated = this._estimateTokens(messages);
        truncated = true;
      }
    }

    if (truncated) {
      console.log(
        `✂️  [Truncate] Messages truncated to fit context: ~${estimated} tokens (target: ${target}, limit: ${contextLimit})`
      );
    }
    return truncated;
  },

  /**
   * Compact (summarize) the conversation history to free up context space.
   */
  async _compactHistory(
    this: AgentManager,
    agent: LiveAgent,
    keepRecent: number = 10
  ): Promise<void> {
    const history = agent.conversationHistory;
    if (history.length <= keepRecent + 2) {
      agent.conversationHistory = history.slice(-keepRecent);
      saveAgent(agent);
      console.log(
        `🗜️  [Compact] "${agent.name}": hard truncation to ${agent.conversationHistory.length} msgs (history too short for summary)`
      );
      return;
    }

    const contextLimit = this.resolveLlmConfig(agent).contextLength || agent.contextLength || 8192;

    const perMsgTruncate =
      contextLimit >= 200000
        ? 8000
        : contextLimit >= 128000
          ? 6000
          : contextLimit >= 32000
            ? 4000
            : 2000;
    const summaryInputCap =
      contextLimit >= 200000
        ? 100000
        : contextLimit >= 128000
          ? 60000
          : contextLimit >= 32000
            ? 30000
            : 12000;
    const summaryMaxTokens =
      contextLimit >= 200000
        ? 4096
        : contextLimit >= 128000
          ? 3072
          : contextLimit >= 32000
            ? 2048
            : 1024;
    const summaryMaxWords = contextLimit >= 128000 ? 2000 : 500;

    // The summary takes a while: messages can arrive meanwhile (another
    // instance's, merged by saveAgent), and the repo or security profile can
    // change, which replaces the whole conversation.
    const compacted = new Set(history);
    const { project, securityProfile } = agent;
    const contextChanged = () =>
      agent.project !== project || agent.securityProfile?.taskId !== securityProfile?.taskId;
    const arrivedMeanwhile = () => agent.conversationHistory.filter(m => !compacted.has(m));

    const existingSummary = history.find(m => m.type === 'compaction-summary');
    const realHistory = history.filter(m => m.type !== 'compaction-summary');

    const toSummarize = realHistory.slice(0, realHistory.length - keepRecent);
    const toKeep = realHistory.slice(-keepRecent);

    const summaryParts: string[] = [];

    if (existingSummary) {
      summaryParts.push(`[PREVIOUS SUMMARY]:\n${existingSummary.content}`);
    }

    for (const m of toSummarize) {
      const role = m.role === 'user' ? 'User' : 'Assistant';
      const rawContent = m.content || '';
      const content =
        rawContent.length > perMsgTruncate
          ? rawContent.slice(0, perMsgTruncate) +
            `... [truncated, ${rawContent.length} chars total]`
          : rawContent;
      // The tool results themselves are not in `content` ("(used tools: …)"):
      // a digest per call tells the summarizer what was read, changed and tested.
      const digests = historyToolDigests([m]);
      const shown = digests.slice(-SUMMARY_DIGESTS_PER_MESSAGE);
      const toolLines =
        shown.length > 0
          ? `\n[Tools]:${digests.length > shown.length ? ` (${digests.length - shown.length} earlier calls omitted)` : ''}\n${shown.map(d => `- ${d}`).join('\n')}`
          : '';
      summaryParts.push(`[${role}]: ${content}${toolLines}`);
    }

    const summaryInput = summaryParts.join('\n\n');

    try {
      const llmConfig = this.resolveLlmConfig(agent);
      const provider = createProvider({
        runnerNode: agent.runnerNode,
        provider: llmConfig.provider,
        model: llmConfig.model,
        endpoint: llmConfig.endpoint,
        apiKey: llmConfig.apiKey,
        agentId: agent.id,
        ownerId: agent.ownerId || null,
      });

      const msgCount = toSummarize.length + (existingSummary ? 1 : 0);
      console.log(
        `🗜️  [Compact] "${agent.name}": summarizing ${msgCount} messages (${summaryInput.length} chars input, cap ${summaryInputCap}), keeping ${toKeep.length} recent, context ${contextLimit}, model=${llmConfig.model}`
      );

      const maxSummaryInputChars = Math.min(
        summaryInputCap,
        (contextLimit - summaryMaxTokens - 1000) * 3
      );
      const summaryMessages = [
        {
          role: 'system',
          content: `You are a conversation summarizer. Produce a concise but thorough summary of the conversation below.${existingSummary ? ' A previous summary is included — integrate it with the new messages into one unified summary.' : ''} Preserve: key decisions made, files modified and their changes, errors encountered and how they were resolved, current task status, tools/commands used, and any important context the assistant needs to continue working effectively. Be factual and structured. Use bullet points grouped by topic. Maximum ${summaryMaxWords} words.`,
        },
        {
          role: 'user',
          content: `Summarize this conversation:\n\n${summaryInput.slice(0, maxSummaryInputChars)}`,
        },
      ];
      this._truncateMessagesToFit(summaryMessages, contextLimit, summaryMaxTokens);

      let summaryResponse = await provider.chat(summaryMessages, {
        temperature: 0.2,
        maxTokens: summaryMaxTokens,
        contextLength: contextLimit,
      });

      let summaryText = summaryResponse.content || '';

      if (!summaryText.trim()) {
        console.warn(
          `🗜️  [Compact] "${agent.name}": first summary attempt returned empty (model=${llmConfig.model}) — retrying with simpler prompt`
        );
        const retryMessages = [
          {
            role: 'user',
            content: `Summarize the following conversation in bullet points. Keep it concise.\n\n${summaryInput.slice(0, Math.floor(maxSummaryInputChars / 2))}`,
          },
        ];
        this._truncateMessagesToFit(retryMessages, contextLimit, summaryMaxTokens);
        summaryResponse = await provider.chat(retryMessages, {
          temperature: 0.3,
          maxTokens: summaryMaxTokens,
          contextLength: contextLimit,
        });
        summaryText = summaryResponse.content || '';
      }

      if (!summaryText.trim())
        throw new Error(
          `Empty summary after retry (model=${llmConfig.model}, provider=${llmConfig.provider})`
        );

      if (contextChanged()) return;
      agent.conversationHistory = [
        {
          role: 'assistant',
          content: `[CONVERSATION SUMMARY — earlier messages were compacted to save context]\n\n${summaryText}`,
          timestamp: new Date().toISOString(),
          type: 'compaction-summary',
        },
        ...toKeep,
        ...arrivedMeanwhile(),
      ];

      saveAgent(agent);
      console.log(
        `🗜️  [Compact] "${agent.name}": compacted ${history.length} → ${agent.conversationHistory.length} messages (summary: ${summaryText.length} chars)`
      );
    } catch (summaryErr: any) {
      if (contextChanged()) return;
      console.warn(
        `🗜️  [Compact] "${agent.name}": summarization failed (${summaryErr.message}), building mechanical summary`
      );

      const filesRead = new Set<string>();
      const filesWritten = new Set<string>();
      const commandsRun: string[] = [];
      const toolCalls: string[] = [];
      const errors: string[] = [];
      const userRequests: string[] = [];

      for (const m of toSummarize) {
        const content = m.content || '';
        if (m.role === 'assistant') {
          const nativeToolTrace = Array.isArray(m.nativeToolTrace) ? m.nativeToolTrace : [];
          for (const trace of nativeToolTrace) {
            const args = trace?.arguments || {};
            if (trace?.name === 'read_file' && args.path) filesRead.add(String(args.path));
            if (
              (trace?.name === 'write_file' ||
                trace?.name === 'edit_file' ||
                trace?.name === 'append_file') &&
              args.path
            ) {
              filesWritten.add(String(args.path));
            }
            if (trace?.name === 'run_command' && args.command) {
              commandsRun.push(String(args.command).slice(0, 80));
            }
            if (
              trace?.name &&
              !['read_file', 'write_file', 'edit_file', 'append_file', 'run_command'].includes(
                trace.name
              )
            ) {
              toolCalls.push(trace.name);
            }
          }
        } else if (m.role === 'user') {
          if (
            content.includes('Error') ||
            content.includes('error') ||
            content.includes('failed')
          ) {
            const errPreview = content.slice(0, 150).replace(/\n/g, ' ');
            errors.push(errPreview);
          }
          if (!m.type && content.length > 10 && content.length < 500) {
            userRequests.push(content.slice(0, 150));
          }
        }
      }

      const parts: string[] = [];
      parts.push(`[MECHANICAL SUMMARY — ${toSummarize.length} messages compacted]`);
      if (userRequests.length > 0) parts.push(`Tasks: ${userRequests.slice(0, 3).join(' | ')}`);
      if (filesRead.size > 0)
        parts.push(
          `Read ${filesRead.size} file(s): ${[...filesRead].slice(0, 5).join(', ')}${filesRead.size > 5 ? ` +${filesRead.size - 5} more` : ''}`
        );
      if (filesWritten.size > 0)
        parts.push(
          `Wrote ${filesWritten.size} file(s): ${[...filesWritten].slice(0, 5).join(', ')}${filesWritten.size > 5 ? ` +${filesWritten.size - 5} more` : ''}`
        );
      if (commandsRun.length > 0) parts.push(`Ran ${commandsRun.length} command(s)`);
      if (toolCalls.length > 0) parts.push(`${toolCalls.length} other tool call(s)`);
      if (errors.length > 0) parts.push(`${errors.length} error(s): ${errors[0].slice(0, 80)}`);
      const recentTools = historyToolDigests(toSummarize).slice(-MECHANICAL_RECENT_DIGESTS);
      if (recentTools.length > 0) {
        parts.push(`Last tool results:\n${recentTools.map(d => `- ${d}`).join('\n')}`);
      }
      const mechanicalSummary = parts.join('\n');

      if (existingSummary) {
        existingSummary.content += `\n\n${mechanicalSummary}`;
        agent.conversationHistory = [existingSummary, ...toKeep, ...arrivedMeanwhile()];
      } else {
        agent.conversationHistory = [
          {
            role: 'assistant',
            content: mechanicalSummary,
            timestamp: new Date().toISOString(),
            type: 'compaction-summary',
          },
          ...toKeep,
          ...arrivedMeanwhile(),
        ];
      }
      const maxPerMsg = Math.floor(
        ((contextLimit * 3) / Math.max(agent.conversationHistory.length, 1)) * 0.6
      );
      for (const m of agent.conversationHistory) {
        if (m.type === 'compaction-summary') continue;
        // The trace is replayed as call/result pairs: cap its results too.
        if (Array.isArray(m.nativeToolTrace)) {
          m.nativeToolTrace = m.nativeToolTrace.map(capStoredTraceEntry);
        }
        if ((m.content || '').length > maxPerMsg) {
          m.content =
            m.content.slice(0, maxPerMsg) +
            `\n\n... [hard-truncated from ${m.content.length} to ${maxPerMsg} chars]`;
        }
      }
      saveAgent(agent);
    }

    this._emit('agent:updated', this._sanitize(agent));
  },
};
