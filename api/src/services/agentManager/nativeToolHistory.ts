import {
  capArguments,
  DIGEST_ARG_MAX_CHARS,
  toolTraceDigest,
  type TraceEntryLike,
  type TraceResultLike,
} from './toolTraceDigest.js';

/** A bounded turn is resumable, never a successful workflow decision. */
export class ToolBudgetReachedError extends Error {
  constructor() {
    super('Tool limit reached; work remains incomplete. Resume from the saved tool results.');
    this.name = 'ToolBudgetReachedError';
  }
}

export const TOOL_BUDGET_NOTICE =
  '\n\n⚠️ Limite atteinte — travail à poursuivre. Les résultats des outils sont conservés pour la reprise.\n\n';

export const LOOP_STOP_NOTICE =
  '\n\n🔁 Boucle détectée — même appel ou même erreur répétés après un avertissement. Tour arrêté ; les résultats des outils sont conservés pour la reprise.\n\n';

/** Context assumed when the LLM config leaves contextLength unset (0). */
export const DEFAULT_CONTEXT_TOKENS = 131072;

/** Per-result ceiling, in chars (~3 chars/token, the estimate compaction uses):
 * one result may take ~12% of the window, and one round's results together
 * ~40%. An unbounded result (a 500k-char log dump) otherwise fills the window,
 * leaving the model no output budget, and the request fails upstream. */
export function toolResultMaxChars(contextTokens: number, resultsInRound = 1): number {
  const ctx = contextTokens > 0 ? contextTokens : DEFAULT_CONTEXT_TOKENS;
  const perResult = Math.floor(ctx * 0.12 * 3);
  const perRoundShare = Math.floor((ctx * 0.4 * 3) / Math.max(1, resultsInRound));
  return Math.max(4000, Math.min(perResult, perRoundShare));
}

/** Keep the head and tail of an oversized tool result, with a notice the model
 * can act on (narrow the request) instead of silently losing the output. */
export function capToolResultContent(content: string, maxChars: number): string {
  if (content.length <= maxChars) return content;
  const notice =
    `\n\n... [tool output truncated: ${content.length} chars, only the beginning and the end are shown. ` +
    'Narrow the request (filters, line ranges, limits, size) to see the rest.] ...\n\n';
  const budget = Math.max(0, maxChars - notice.length);
  const head = Math.ceil(budget * 0.7);
  const tail = budget - head;
  return content.slice(0, head) + notice + (tail > 0 ? content.slice(-tail) : '');
}

/** The role:'tool' message body for one result, bounded to maxChars. */
export function toolResultContent(
  result:
    | {
        success?: boolean;
        result?: unknown;
        error?: unknown;
        meta?: { exitCode?: unknown; truncated?: unknown } | null;
      }
    | undefined,
  maxChars: number
): string {
  const success = Boolean(result?.success);
  // run_command reports a non-zero exit with success:true (its output is still
  // useful), so the exit status and truncation must reach the model explicitly.
  const exitCode = result?.meta?.exitCode;
  const truncated = result?.meta?.truncated;
  return capToolResultContent(
    JSON.stringify({
      success,
      ...(typeof exitCode === 'number' ? { exit_code: exitCode } : {}),
      ...(typeof truncated === 'boolean' ? { truncated } : {}),
      result: result?.result ?? null,
      error: success ? null : result?.error || 'Tool execution failed.',
    }),
    maxChars
  );
}

interface HistoryMessage {
  role: string;
  content?: string;
  nativeToolTrace?: TraceEntryLike[];
  [key: string]: unknown;
}

interface WorkflowScope {
  taskId?: string;
  mode?: string;
  currentStatus?: string;
}

export interface ReplayOptions {
  /** K: replay only the last K results in full, older ones as a one-line
   * digest (Lot 2). Unset = every result in full (baseline). */
  fullResults?: number;
}

/** Ids our providers invent when the model sends none (`call_${index}`):
 * every turn restarts at call_0, so a replayed one would collide with the
 * calls of the turn in progress. */
const FALLBACK_CALL_ID = /^call_\d+$/;

function isReplayable(trace: TraceEntryLike | undefined): trace is TraceEntryLike & {
  id: string;
  name: string;
  result: TraceResultLike;
} {
  return Boolean(trace?.id && trace?.name && trace.result);
}

/** Expand the durable trace into complete call/result pairs for the provider.
 * Return fresh messages: context truncation must never mutate stored history.
 * Calls are context only; replaying them does not execute them again.
 * With `fullResults` (Lot 2), the last K results across the whole history are
 * kept in full and older ones shrink to a one-line digest. The output always
 * goes through ensureToolPairing, so no call lacks its result (and no result
 * lacks its call), which Anthropic and OpenAI reject with a 400. */
export function replayNativeToolHistory(
  messages: HistoryMessage[],
  contextTokens: number = DEFAULT_CONTEXT_TOKENS,
  options: ReplayOptions = {}
): HistoryMessage[] {
  const keepFull = options.fullResults;
  const reducing = typeof keepFull === 'number' && keepFull >= 0;
  let remaining = 0;
  if (reducing) {
    for (const message of messages) {
      if (message.role !== 'assistant' || !Array.isArray(message.nativeToolTrace)) continue;
      remaining += message.nativeToolTrace.filter(isReplayable).length;
    }
  }
  // Lot 2: the K full results share one round's budget (~40% of the window).
  const sharedMaxChars = reducing
    ? toolResultMaxChars(contextTokens, Math.max(1, Math.min(keepFull, remaining)))
    : 0;

  const replayed = messages.flatMap(message => {
    const { nativeToolTrace, ...copy } = message;
    if (message.role !== 'assistant' || !Array.isArray(nativeToolTrace)) return [copy];
    const replay: HistoryMessage[] = [];
    const maxChars = reducing
      ? sharedMaxChars
      : toolResultMaxChars(contextTokens, nativeToolTrace.length);
    for (const trace of nativeToolTrace) {
      if (!isReplayable(trace)) continue;
      const full = !reducing || remaining-- <= keepFull;
      if (full) {
        replay.push({
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: trace.id,
              name: trace.name,
              arguments: reducing ? capArguments(trace.arguments, maxChars) : trace.arguments || {},
            },
          ],
        });
        replay.push({
          role: 'tool',
          toolCallId: trace.id,
          toolError: !trace.result.success,
          content: toolResultContent(trace.result, maxChars),
        });
      } else {
        replay.push({
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: trace.id,
              name: trace.name,
              arguments: capArguments(trace.arguments, DIGEST_ARG_MAX_CHARS),
            },
          ],
        });
        replay.push({
          role: 'tool',
          toolCallId: trace.id,
          toolError: !trace.result.success,
          content: `[older result, output not kept] ${toolTraceDigest(trace)}`,
        });
      }
    }
    replay.push(copy);
    return replay;
  });
  return ensureToolPairing(replayed);
}

interface ToolCallLike {
  id?: unknown;
  name?: unknown;
  [key: string]: unknown;
}

/**
 * Allocate once per prompt, including live rounds. A provider may restart
 * numbering on every response or even repeat an id within the same batch.
 * Reserve ids before dispatch so results can still be joined unambiguously.
 */
export function toolCallIdAllocator(history: HistoryMessage[] = []) {
  const seen = new Set<string>();
  for (const m of history) {
    if (m.role === 'tool' && typeof m.toolCallId === 'string') seen.add(m.toolCallId);
  }
  let renamed = 0;
  return (requested: string): string => {
    let id = requested;
    if (!id || seen.has(id) || FALLBACK_CALL_ID.test(id)) {
      do id = `r${(renamed++).toString(36).padStart(8, '0')}`;
      while (seen.has(id));
    }
    seen.add(id);
    return id;
  };
}

/** Make every assistant tool call carry exactly one result right after it.
 *  - a call with no result gets a synthetic failed result;
 *  - a result with no call just before it (orphan) is dropped;
 *  - a call id seen earlier (or one of our `call_N` fallbacks) is renamed, with
 *    its result, to a fresh 9-char alphanumeric id (valid for Mistral's id
 *    format, Anthropic's `tool_use.id` pattern and OpenAI).
 *  Returns new message objects where it changes something; never mutates. */
export function ensureToolPairing(messages: HistoryMessage[]): HistoryMessage[] {
  const out: HistoryMessage[] = [];
  const reserveId = toolCallIdAllocator();
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === 'tool') continue; // reached only when orphaned: dropped
    const calls = Array.isArray(m.toolCalls) ? (m.toolCalls as ToolCallLike[]) : [];
    if (m.role !== 'assistant' || calls.length === 0) {
      out.push(m);
      continue;
    }
    const results = new Map<string, HistoryMessage>();
    let j = i + 1;
    for (; j < messages.length && messages[j].role === 'tool'; j++) {
      const id = messages[j].toolCallId;
      if (typeof id === 'string' && !results.has(id)) results.set(id, messages[j]);
    }
    const keptCalls: ToolCallLike[] = [];
    const toolMessages: HistoryMessage[] = [];
    for (const call of calls) {
      if (typeof call?.id !== 'string' || !call.id || typeof call.name !== 'string') continue;
      const id = reserveId(call.id);
      const result = results.get(call.id);
      results.delete(call.id);
      keptCalls.push(id === call.id ? call : { ...call, id });
      toolMessages.push(
        result
          ? id === call.id
            ? result
            : { ...result, toolCallId: id }
          : {
              role: 'tool',
              toolCallId: id,
              toolError: true,
              content: JSON.stringify({
                success: false,
                result: null,
                error: 'No result was recorded for this tool call.',
              }),
            }
      );
    }
    if (keptCalls.length > 0) {
      out.push({ ...m, toolCalls: keptCalls }, ...toolMessages);
    } else if (m.content) {
      const rest = { ...m };
      delete rest.toolCalls;
      out.push(rest);
    }
    i = j - 1;
  }
  return out;
}

/** Only resume an interrupted action with the same task, mode and column.
 * Include its earlier interrupted turns so successive retries retain progress. */
export function interruptedWorkflowHistory(
  history: HistoryMessage[],
  meta: WorkflowScope
): HistoryMessage[] {
  const matches = (m: HistoryMessage) =>
    m.taskId === meta.taskId &&
    m.workflowMode === meta.mode &&
    m.workflowStatus === meta.currentStatus;
  let last = history.length - 1;
  while (last >= 0 && !(history[last].role === 'assistant' && matches(history[last]))) last--;
  if (last < 0 || history[last].interruption !== 'tool-budget') return [];
  const resumed: HistoryMessage[] = [];
  for (let i = last; i >= 0; i--) {
    const m = history[i];
    if (m.role !== 'assistant' || !matches(m)) continue;
    if (m.interruption !== 'tool-budget') break;
    resumed.unshift(m);
  }
  return resumed;
}
