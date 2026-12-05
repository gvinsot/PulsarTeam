// ─── Native tool trace: one-line digests and storage caps ──────────────────
//
// ADR docs/adr-sandbox-agentic-loop-2026-11-06.md, Lot 2 §6 (P1). The
// nativeToolTrace of an assistant history entry is replayed to the model as
// call/result pairs (nativeToolHistory.ts › replayNativeToolHistory). With
// AGENT_LOOP_V2_LOT2 on:
//   - only the last K results (AGENT_LOOP_REPLAY_FULL_RESULTS, default 8) are
//     replayed in full; older ones become a one-line digest such as
//     `read_file src/a.ts L1-200 ✓` or `run_command "npm test" exit=1`;
//   - each stored result (and long argument string) is capped with
//     truncateMiddle, so the persisted history does not grow without bound.
// The digest is also what compaction (compaction.ts) keeps of the trace.
import { truncateMiddle } from '../../lib/truncateMiddle.js';
import { activeLoopLots } from './loopMetrics.js';

export interface TraceResultLike {
  success?: boolean;
  result?: unknown;
  error?: unknown;
  meta?: { exitCode?: unknown; truncated?: unknown; [key: string]: unknown } | null;
  [key: string]: unknown;
}

export interface TraceEntryLike {
  id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
  result?: TraceResultLike;
  [key: string]: unknown;
}

/** K: results replayed in full when AGENT_LOOP_REPLAY_FULL_RESULTS is unset. */
export const DEFAULT_REPLAY_FULL_RESULTS = 8;
/** Stored size of one result (`result.result`), in chars. */
export const STORED_RESULT_MAX_CHARS = 20_000;
/** Stored size of one argument string (write_file content, edit_file strings). */
export const STORED_ARG_MAX_CHARS = 20_000;
/** Stored size of one error message. */
export const STORED_ERROR_MAX_CHARS = 4_000;
/** Argument strings of a digested (older) call are cut to this many chars. */
export const DIGEST_ARG_MAX_CHARS = 200;

/** Lot 2 (replay reduction + stored cap) is on: `AGENT_LOOP_V2_LOT2=true`. */
export function isLot2Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return activeLoopLots(env).includes(2);
}

/** K, from `AGENT_LOOP_REPLAY_FULL_RESULTS` (a non-negative integer), else 8. */
export function replayFullResults(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.AGENT_LOOP_REPLAY_FULL_RESULTS || '').trim();
  if (!/^\d+$/.test(raw)) return DEFAULT_REPLAY_FULL_RESULTS;
  return Number.parseInt(raw, 10);
}

const asText = (value: unknown): string =>
  typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '';

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Last `cat -n` line number in a read_file result (Lot 1 format). */
function lastNumberedLine(result: unknown): string {
  if (typeof result !== 'string') return '';
  let last = '';
  for (const match of result.matchAll(/^\s*(\d+)\t/gm)) last = match[1];
  return last;
}

function subjectOf(name: string, args: Record<string, unknown>, result: unknown): string {
  const path = oneLine(asText(args.path), 120);
  switch (name) {
    case 'read_file': {
      const start = asText(args.start_line) || '1';
      const end = asText(args.end_line) || lastNumberedLine(result);
      return end ? `${path} L${start}-${end}` : path;
    }
    case 'run_command': {
      const command = `"${oneLine(asText(args.command), 80)}"`;
      return args.background === true ? `${command} (background)` : command;
    }
    case 'search_files':
    case 'glob': {
      const pattern = asText(args.pattern) || asText(args.query);
      return [pattern ? `"${oneLine(pattern, 80)}"` : '', path].filter(Boolean).join(' ');
    }
    default: {
      if (path) return path;
      // First short scalar argument identifies the call well enough.
      for (const value of Object.values(args)) {
        const text = asText(value);
        if (text) return oneLine(text, 60);
      }
      return '';
    }
  }
}

/** One line saying what a call did and how it ended. */
export function toolTraceDigest(trace: TraceEntryLike): string {
  const name = trace.name || 'tool';
  const args = trace.arguments && typeof trace.arguments === 'object' ? trace.arguments : {};
  const result = trace.result;
  const exitCode = result?.meta?.exitCode;
  const subject = subjectOf(name, args, result?.result);
  let status: string;
  if (typeof exitCode === 'number') {
    status = `exit=${exitCode}`;
    if (!result?.success && result?.error) status += ` ✗ ${oneLine(asText(result.error), 120)}`;
  } else if (result?.success) {
    status = '✓';
  } else {
    const error = oneLine(asText(result?.error), 120);
    status = error ? `✗ ${error}` : '✗';
  }
  return [name, subject, status].filter(Boolean).join(' ');
}

/** Cut every string argument longer than `max`, keeping its head and tail. */
export function capArguments(
  args: Record<string, unknown> | undefined,
  max: number
): Record<string, unknown> {
  if (!args || typeof args !== 'object') return {};
  let changed = false;
  const capped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === 'string' && value.length > max) {
      capped[key] = truncateMiddle(value, max, Math.floor(max * 0.6));
      changed = true;
    } else {
      capped[key] = value;
    }
  }
  return changed ? capped : args;
}

/** A copy of one trace entry whose result, error and argument strings fit the
 * storage caps. Meta (exitCode, command, …) is kept as is: completionGuard
 * reads it. Never mutates the input. */
export function capStoredTraceEntry<T extends TraceEntryLike>(entry: T): T {
  if (!entry || typeof entry !== 'object') return entry;
  const out: T = { ...entry };
  if (entry.arguments) out.arguments = capArguments(entry.arguments, STORED_ARG_MAX_CHARS);
  const result = entry.result;
  if (result && typeof result === 'object') {
    const capped: TraceResultLike = { ...result };
    const value = result.result;
    if (typeof value === 'string') {
      if (value.length > STORED_RESULT_MAX_CHARS) {
        capped.result = truncateMiddle(value, STORED_RESULT_MAX_CHARS, 6_000);
      }
    } else if (value !== undefined && value !== null && typeof value === 'object') {
      const json = JSON.stringify(value) ?? '';
      if (json.length > STORED_RESULT_MAX_CHARS) {
        capped.result = truncateMiddle(json, STORED_RESULT_MAX_CHARS, 6_000);
      }
    }
    if (typeof result.error === 'string' && result.error.length > STORED_ERROR_MAX_CHARS) {
      capped.error = truncateMiddle(result.error, STORED_ERROR_MAX_CHARS, 1_000);
    }
    out.result = capped;
  }
  return out;
}

/** Digest lines of the traces in `messages` (oldest first), for compaction. */
export function historyToolDigests(messages: Array<{ role?: unknown; nativeToolTrace?: unknown }>) {
  const lines: string[] = [];
  for (const message of messages) {
    if (message?.role !== 'assistant' || !Array.isArray(message.nativeToolTrace)) continue;
    for (const trace of message.nativeToolTrace as TraceEntryLike[]) {
      if (trace?.name) lines.push(toolTraceDigest(trace));
    }
  }
  return lines;
}
