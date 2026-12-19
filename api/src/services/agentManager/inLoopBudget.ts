// ─── Sliding replay budget inside one message (Lot 2, long loops) ──────────
//
// Lot 2 (toolTraceDigest.ts, nativeToolHistory.ts) shrinks what the *next*
// message replays: the last K results in full, older ones as a one-line
// digest. Inside one message, though, the native loop (chat.ts) keeps every
// round's role:'tool' message in `messages` and resends all of them on each of
// up to 40 model calls, so the input of a long loop grows quadratically.
//
// With AGENT_LOOP_V2_LOT2 on and AGENT_LOOP_INLOOP_FULL_RESULTS=K set, the
// loop calls slideToolResults() before each continuation:
//   - the last K tool results of the prompt stay in full;
//   - the latest failed result (toolError or exit_code ≠ 0) stays in full too:
//     it is the error the model is working on, even if K successes followed;
//   - older results become `[older result, output not kept] <digest>` and the
//     string arguments of their calls are cut to DIGEST_ARG_MAX_CHARS.
// Digesting happens in batches (hysteresis): only once more than K + slack
// results are full, and then down to K. The prompt prefix therefore stays
// byte-identical for `slack` rounds at a time, which keeps the provider's
// prefix cache (vLLM APC, OpenAI/Anthropic automatic caching) useful.
//
// Call/result pairs and ids are never touched, only result text and argument
// strings, so ensureToolPairing's guarantees still hold. Unset = off: the loop
// behaves exactly as before. The stored nativeToolTrace is not affected.
import {
  capArguments,
  DIGEST_ARG_MAX_CHARS,
  isLot2Enabled,
  replayFullResults,
  toolTraceDigest,
  type TraceEntryLike,
} from './toolTraceDigest.js';

/** Prefix of a digested result (same text as the cross-message replay). */
export const DIGEST_PREFIX = '[older result, output not kept] ';

export interface SlidingBudget {
  /** Results kept in full after a digest pass. */
  keepFull: number;
  /** Extra full results tolerated before the next pass (hysteresis). */
  slack: number;
}

/** In-loop budget from the environment, or null when off (the default).
 * Needs AGENT_LOOP_V2_LOT2 on and AGENT_LOOP_INLOOP_FULL_RESULTS set to a
 * non-negative integer. AGENT_LOOP_INLOOP_SLACK (default = K, min 1) sets the
 * hysteresis. */
export function inLoopBudget(env: NodeJS.ProcessEnv = process.env): SlidingBudget | null {
  if (!isLot2Enabled(env)) return null;
  const raw = (env.AGENT_LOOP_INLOOP_FULL_RESULTS || '').trim();
  if (!/^\d+$/.test(raw)) return null;
  const keepFull = Number.parseInt(raw, 10);
  const rawSlack = (env.AGENT_LOOP_INLOOP_SLACK || '').trim();
  const slack = /^\d+$/.test(rawSlack) ? Number.parseInt(rawSlack, 10) : keepFull;
  return { keepFull, slack: Math.max(1, slack) };
}

interface LoopMessage {
  role: string;
  content?: unknown;
  toolCalls?: unknown;
  toolCallId?: unknown;
  toolError?: unknown;
  [key: string]: unknown;
}

interface CallLike {
  id?: unknown;
  name?: unknown;
  arguments?: unknown;
  [key: string]: unknown;
}

/** Rebuild the result part of a trace from a role:'tool' body, for calls that
 * have no stored trace (renamed replay ids). Bodies are the JSON envelope of
 * toolResultContent; a capped body is not valid JSON, so fall back to the flag. */
function resultFromBody(content: unknown, failed: boolean): TraceEntryLike['result'] {
  if (typeof content === 'string') {
    try {
      const parsed = JSON.parse(content) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object') {
        return {
          success: parsed.success === true,
          error: parsed.error,
          meta: typeof parsed.exit_code === 'number' ? { exitCode: parsed.exit_code } : null,
        };
      }
    } catch {
      /* capped or non-JSON body */
    }
  }
  return { success: !failed };
}

/** run_command reports a non-zero exit with success:true; it is still the error
 * the model is working on. */
const NON_ZERO_EXIT = /"exit_code":(?:-|[1-9])/;

export interface SlideStats {
  digested: number;
  charsSaved: number;
}

/** Digest the oldest full tool results of `messages` in place (array slots
 * are replaced with new objects; message objects are never mutated) once more
 * than keepFull + slack are full. `traces` maps a call id to its stored trace
 * entry, for an accurate digest (path, line range, exit code). */
export function slideToolResults(
  messages: LoopMessage[],
  budget: SlidingBudget,
  traces: ReadonlyMap<string, TraceEntryLike> = new Map()
): SlideStats {
  const stats: SlideStats = { digested: 0, charsSaved: 0 };
  const full: number[] = [];
  let lastFailed = -1;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== 'tool' || typeof m.content !== 'string') continue;
    if (m.content.startsWith(DIGEST_PREFIX)) continue;
    full.push(i);
    if (m.toolError || NON_ZERO_EXIT.test(m.content)) lastFailed = i;
  }
  if (full.length <= budget.keepFull + budget.slack) return stats;

  const keep = new Set(full.slice(full.length - budget.keepFull));
  if (lastFailed >= 0) keep.add(lastFailed);
  const victims = full.filter(i => !keep.has(i));
  if (victims.length === 0) return stats;

  // Index the calls once: call id → [assistant message index].
  const owner = new Map<string, number>();
  for (let i = 0; i < messages.length; i++) {
    const calls = messages[i].toolCalls;
    if (messages[i].role !== 'assistant' || !Array.isArray(calls)) continue;
    for (const call of calls as CallLike[]) {
      if (typeof call?.id === 'string') owner.set(call.id, i);
    }
  }

  const digestedIds = new Map<number, Set<string>>();
  for (const i of victims) {
    const m = messages[i];
    const id = typeof m.toolCallId === 'string' ? m.toolCallId : '';
    const ownerIndex = owner.get(id);
    const call =
      ownerIndex === undefined
        ? undefined
        : (messages[ownerIndex].toolCalls as CallLike[]).find(c => c?.id === id);
    const stored = traces.get(id);
    const trace: TraceEntryLike = stored ?? {
      name: typeof call?.name === 'string' ? call.name : 'tool',
      arguments:
        call?.arguments && typeof call.arguments === 'object'
          ? (call.arguments as Record<string, unknown>)
          : {},
      result: resultFromBody(m.content, Boolean(m.toolError)),
    };
    const content = `${DIGEST_PREFIX}${toolTraceDigest(trace)}`;
    stats.charsSaved += (m.content as string).length - content.length;
    stats.digested++;
    messages[i] = { ...m, content };
    if (ownerIndex !== undefined) {
      const ids = digestedIds.get(ownerIndex) ?? new Set<string>();
      ids.add(id);
      digestedIds.set(ownerIndex, ids);
    }
  }

  for (const [index, ids] of digestedIds) {
    const m = messages[index];
    let saved = 0;
    const calls = (m.toolCalls as CallLike[]).map(call => {
      if (typeof call?.id !== 'string' || !ids.has(call.id)) return call;
      const args =
        call.arguments && typeof call.arguments === 'object'
          ? (call.arguments as Record<string, unknown>)
          : undefined;
      const capped = capArguments(args, DIGEST_ARG_MAX_CHARS);
      if (capped === args || !args) return call;
      saved += JSON.stringify(args).length - JSON.stringify(capped).length;
      return { ...call, arguments: capped };
    });
    if (saved > 0) {
      stats.charsSaved += saved;
      messages[index] = { ...m, toolCalls: calls };
    }
  }
  return stats;
}

/** What a loop-metrics entry records about the replay settings when Lot 2 is
 * on (null when off): K across messages, and the in-loop K (null = off). */
export function replaySettings(
  env: NodeJS.ProcessEnv = process.env
): { full: number; inLoop: number | null } | null {
  if (!isLot2Enabled(env)) return null;
  return { full: replayFullResults(env), inLoop: inLoopBudget(env)?.keepFull ?? null };
}
