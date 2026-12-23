import { z } from 'zod';

// Only the generic CLI backends. Claude and Codex have dedicated OAuth stores.
export const runnerAuthScope = z.object({
  runner: z.enum(['vibe', 'hermes', 'opencode', 'openclaw', 'gemini', 'aider']),
  agentId: z.string().uuid(),
  ownerId: z.string().uuid(),
});

export const runnerAuthUpdate = z.object({
  version: z.string().uuid().nullable(),
  files: z.record(z.string(), z.string()),
});
