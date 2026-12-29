import { z } from 'zod';
import { maxToolRoundsSchema } from './agents.js';
import { reasoningEffortSchema } from './reasoningEffort.js';

// Other legacy LLM fields retain their existing handling in the route.
export const llmConfigBodySchema = z
  .object({
    reasoningEffort: reasoningEffortSchema.nullable().optional(),
    maxToolRounds: maxToolRoundsSchema,
  })
  .passthrough();
