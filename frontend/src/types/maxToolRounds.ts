/**
 * Per-agent native tool round budget (agent.maxToolRounds). Mirrors
 * api/src/services/agentManager/loopGuard.ts: null = default 40, bounds 5..200.
 */
export const DEFAULT_MAX_TOOL_ROUNDS = 40;
export const MIN_MAX_TOOL_ROUNDS = 5;
export const MAX_MAX_TOOL_ROUNDS = 200;

/** Form text → wire value: '' (or not a number) = null (default), else clamped to the bounds. */
export function parseMaxToolRounds(text: string): number | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return null;
  return Math.min(MAX_MAX_TOOL_ROUNDS, Math.max(MIN_MAX_TOOL_ROUNDS, Math.round(n)));
}
