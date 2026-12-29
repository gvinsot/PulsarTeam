// ─── Loop detection for the native tool loop (ADR sandbox agentic loop, P10 / Lot 4 §11) ───
//
// Before this, the only brake on a model that keeps doing the same thing was
// the round budget (MAX_NATIVE_TOOL_ROUNDS): an agent re-reading the same file
// or hitting the same error burned all 40 rounds before being stopped.
//
// Each call gets a fingerprint (tool name + normalized arguments) and each
// failed call an error fingerprint (tool name + normalized error text). At the
// THRESHOLD-th occurrence of either, the guard asks the loop to inject a
// "re-framing" message once; if any fingerprint repeats past the threshold
// after that, it asks the loop to end the turn the way the round budget does.
//
// Successful file writes reset the CALL counters of every other fingerprint:
// `npm test` → fix → `npm test` → fix → `npm test` is progress, not a loop. The
// writing call itself keeps its counter (re-writing the same content is a
// loop), and error counters are never reset (the same error after edits still
// means the approach does not work).

/** Occurrences of one fingerprint that trigger detection. */
export const LOOP_THRESHOLD = 3;

/** Tools whose success changes the workspace, so re-running a check after them is legitimate. */
const MUTATING_TOOLS = new Set(['write_file', 'append_file', 'edit_file']);

/** Max chars of a fingerprint kept for messages / logs. */
const LABEL_MAX = 160;

export interface LoopObservation {
  name: string;
  arguments: Record<string, unknown> | null | undefined;
  result: { success?: boolean; error?: unknown } | null | undefined;
}

export interface LoopRepeat {
  kind: 'call' | 'error';
  /** Readable fingerprint: `read_file {"path":"x"}` or `run_command → error text`. */
  label: string;
  count: number;
}

export type LoopVerdict =
  { action: 'none' } | { action: 'nudge' | 'stop'; repeats: LoopRepeat[]; message: string };

/** Stable, whitespace-insensitive JSON of tool arguments (sorted keys, trimmed strings). */
export function normalizeArgs(value: unknown): string {
  const norm = (v: unknown): unknown => {
    if (typeof v === 'string') return v.trim().replace(/\s+/g, ' ');
    if (Array.isArray(v)) return v.map(norm);
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(v).sort()) {
        const inner = (v as Record<string, unknown>)[key];
        if (inner !== undefined && inner !== null && inner !== '') out[key] = norm(inner);
      }
      return out;
    }
    return v;
  };
  return JSON.stringify(norm(value ?? {}));
}

/** Error text with the volatile parts (ids, numbers, timings) blanked, so "same error" matches. */
export function normalizeError(error: unknown): string {
  const text = typeof error === 'string' ? error : error == null ? '' : JSON.stringify(error);
  return text
    .toLowerCase()
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>')
    .replace(/\b[0-9a-f]{12,}\b/g, '<hex>')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

export function callFingerprint(name: string, args: unknown): string {
  return `${name} ${normalizeArgs(args)}`;
}

export function errorFingerprint(name: string, error: unknown): string {
  return `${name} → ${normalizeError(error)}`;
}

const clip = (s: string) => (s.length > LABEL_MAX ? `${s.slice(0, LABEL_MAX - 1)}…` : s);

export class LoopGuard {
  private readonly callCounts = new Map<string, number>();
  private readonly errorCounts = new Map<string, number>();
  /** Distinct calls in order of first appearance (for the "what was tried" recap). */
  private readonly tried: string[] = [];
  private nudged = false;

  constructor(private readonly threshold: number = LOOP_THRESHOLD) {}

  get hasNudged(): boolean {
    return this.nudged;
  }

  /** Feed one round's calls and results; says whether to re-frame or stop. */
  observeRound(round: LoopObservation[]): LoopVerdict {
    const repeats: LoopRepeat[] = [];
    for (const { name, arguments: args, result } of round) {
      const callFp = callFingerprint(name, args);
      if (MUTATING_TOOLS.has(name) && result?.success) {
        for (const fp of [...this.callCounts.keys()]) {
          if (fp !== callFp) this.callCounts.delete(fp);
        }
      }
      const calls = (this.callCounts.get(callFp) || 0) + 1;
      this.callCounts.set(callFp, calls);
      if (!this.tried.includes(callFp)) this.tried.push(callFp);
      if (calls >= this.threshold)
        repeats.push({ kind: 'call', label: clip(callFp), count: calls });

      if (result && result.success === false && result.error) {
        const errFp = errorFingerprint(name, result.error);
        const errors = (this.errorCounts.get(errFp) || 0) + 1;
        this.errorCounts.set(errFp, errors);
        if (errors >= this.threshold) {
          repeats.push({ kind: 'error', label: clip(errFp), count: errors });
        }
      }
    }
    if (repeats.length === 0) return { action: 'none' };
    if (!this.nudged) {
      this.nudged = true;
      return { action: 'nudge', repeats, message: this.nudgeMessage(repeats) };
    }
    return { action: 'stop', repeats, message: this.stopMessage(repeats) };
  }

  private describe(repeats: LoopRepeat[]): string {
    return repeats
      .map(r =>
        r.kind === 'call'
          ? `- the same call ${r.count} times: ${r.label}`
          : `- the same error ${r.count} times: ${r.label}`
      )
      .join('\n');
  }

  private nudgeMessage(repeats: LoopRepeat[]): string {
    const recent = this.tried.slice(-8).map(fp => `- ${clip(fp)}`);
    return (
      '⚠️ Loop detected. You are repeating yourself:\n' +
      `${this.describe(repeats)}\n\n` +
      `Calls tried so far in this turn (most recent ${recent.length}):\n${recent.join('\n')}\n\n` +
      'Repeating it will give the same result. Stop and change approach: re-read the results ' +
      'above, try a different tool, different arguments or a different hypothesis. If you are ' +
      'blocked, call report_error with what you tried and what is missing. If this repetition ' +
      'continues, this turn will be ended.'
    );
  }

  private stopMessage(repeats: LoopRepeat[]): string {
    return (
      'The repetition continued after the loop warning:\n' +
      `${this.describe(repeats)}\n` +
      'No more tools are available in this turn.'
    );
  }
}

/** Default / bounds of the native tool round budget (`maxToolRounds`, agent or LLM config). */
export const DEFAULT_MAX_TOOL_ROUNDS = 40;
export const MIN_MAX_TOOL_ROUNDS = 5;
export const MAX_MAX_TOOL_ROUNDS = 200;

/** The first valid value (agent, then LLM config), clamped to the bounds; else 40. */
export function resolveMaxToolRounds(...values: unknown[]): number {
  const value = values.find(v => typeof v === 'number' && Number.isFinite(v));
  if (typeof value !== 'number') return DEFAULT_MAX_TOOL_ROUNDS;
  return Math.min(MAX_MAX_TOOL_ROUNDS, Math.max(MIN_MAX_TOOL_ROUNDS, Math.floor(value)));
}
