export const reasoningEfforts = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;
export type ReasoningEffort = (typeof reasoningEfforts)[number];
export function isReasoningEffort(value: string): value is ReasoningEffort {
  return reasoningEfforts.some(effort => effort === value);
}
