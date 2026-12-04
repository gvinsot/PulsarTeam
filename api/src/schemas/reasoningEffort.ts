import { z } from 'zod';

export const reasoningEffortSchema = z.enum([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);
export type ReasoningEffort = z.infer<typeof reasoningEffortSchema>;

/** Null means inherit; never mutate the agent when applying a task override. */
export function resolveReasoningEffort(...values: unknown[]): ReasoningEffort | null {
  for (const value of values) {
    const parsed = reasoningEffortSchema.safeParse(value);
    if (parsed.success) return parsed.data;
  }
  return null;
}

// Other legacy LLM fields retain their existing handling in the route.
export const llmConfigEffortBodySchema = z
  .object({ reasoningEffort: reasoningEffortSchema.nullable().optional() })
  .passthrough();
