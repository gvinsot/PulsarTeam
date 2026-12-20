import { z } from 'zod';

/** Deployment environment names: "prod", "qa", preview slugs… */
const environment = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
  .optional();

export const deployPauseBodySchema = z.object({
  environment,
  /** Seconds before the pause lifts by itself (clamped server-side). */
  ttlSeconds: z.number().int().positive().max(86_400).optional(),
  reason: z.string().max(500).optional(),
});

export const deployResumeBodySchema = z.object({ environment });
