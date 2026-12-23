import { z } from 'zod';
import { decisionActionSchema } from './decision.js';
import { AUTO_RETRY_LIMITS } from '../services/workflow/columnAutoRetry.js';

const PERMISSIONS = ['read', 'edit', 'admin'] as const;

// Column auto-retry (services/workflow/columnAutoRetry.ts). Each part is off when
// its number is absent / null / 0; escalation also needs a non-empty instruction.
const optionalMinutes = (max: number) => z.number().int().min(0).max(max).nullable().optional();
const columnAutoRetrySchema = z
  .object({
    intervalMinutes: optionalMinutes(AUTO_RETRY_LIMITS.MAX_INTERVAL_MINUTES),
    maxRetries: z.number().int().min(0).max(AUTO_RETRY_LIMITS.MAX_RETRIES).nullable().optional(),
    escalateAfterMinutes: optionalMinutes(AUTO_RETRY_LIMITS.MAX_ESCALATE_AFTER_MINUTES),
    escalationInstructions: z
      .string()
      .max(AUTO_RETRY_LIMITS.MAX_INSTRUCTIONS_LENGTH)
      .nullable()
      .optional(),
  })
  .strict()
  .refine(v => !v.escalateAfterMinutes || !!v.escalationInstructions?.trim(), {
    message: 'An escalation delay needs an instruction',
    path: ['escalationInstructions'],
  });

const workflowColumnSchema = z
  .object({
    id: z.string().min(1).max(100),
    label: z.string().min(1).max(100),
    color: z.string().max(50).optional(),
    autoRetry: columnAutoRetrySchema.nullable().optional(),
  })
  .passthrough();

const workflowSchema = z
  .object({
    columns: z.array(workflowColumnSchema).min(1).max(50).optional(),
    transitions: z.array(z.any()).max(200).optional(),
    version: z.number().int().nonnegative().optional(),
  })
  .passthrough()
  .superRefine((workflow, ctx) => {
    for (const [ti, transition] of (workflow.transitions || []).entries()) {
      if (!Array.isArray(transition?.actions)) continue;
      for (const [ai, action] of transition.actions.entries()) {
        if (action?.type !== 'decision_model') continue;
        const parsed = decisionActionSchema.safeParse(action);
        if (!parsed.success) {
          for (const issue of parsed.error.issues)
            ctx.addIssue({
              code: 'custom',
              path: ['transitions', ti, 'actions', ai, ...issue.path],
              message: issue.message,
            });
        } else if (workflow.columns) {
          const targets = [
            ...parsed.data.routes.map(route => route.target),
            parsed.data.fallbackTarget,
          ].filter(Boolean);
          if (targets.some(target => !workflow.columns?.some(column => column.id === target))) {
            ctx.addIssue({
              code: 'custom',
              path: ['transitions', ti, 'actions', ai],
              message: 'Decision destinations must belong to this board',
            });
          }
        }
      }
    }
  });

export const boardListQuery = z.object({
  includeProjectBoards: z.enum(['true', 'false']).optional(),
});

const kanbanSchema = z.object({
  type: z.literal('kanban').optional(),
  projectId: z.string().uuid().optional(),
  name: z.string().min(1).max(100).optional(),
  workflow: workflowSchema.optional(),
  skillLoading: z.enum(['eager', 'lazy']).optional(),
  filters: z.record(z.string(), z.any()).optional(),
});

export const createBoardSchema = z.discriminatedUnion('type', [
  kanbanSchema,
  z
    .object({
      type: z.literal('video_campaign'),
      projectId: z.string().uuid(),
      skillLoading: z.never().optional(),
    })
    .strict(),
]);

// PUT /:id — accept any subset of board fields. We keep this permissive
// because the underlying updateBoard() only persists known columns.
export const updateBoardSchema = z
  .object({
    name: z.string().min(1).max(100).optional(),
    workflow: workflowSchema.optional(),
    skillLoading: z.enum(['eager', 'lazy']).optional(),
    filters: z.record(z.string(), z.any()).optional(),
    plugins: z.array(z.string().max(200)).max(200).optional(),
    mcp_auth: z.record(z.string(), z.any()).optional(),
  })
  .passthrough();

export const updateWorkflowSchema = workflowSchema.refine(
  v => Array.isArray(v.columns) && v.columns.length > 0,
  { message: 'Invalid workflow: must have columns' }
);

export const updatePluginsSchema = z.object({
  plugins: z.array(z.string().min(1).max(200)).max(200),
});

export const pluginAssignSchema = z.object({
  pluginId: z.string().min(1).max(200),
});

export const mcpAuthSchema = z.record(z.string(), z.any());

export const createShareSchema = z
  .object({
    userId: z.string().uuid().optional(),
    username: z.string().min(1).max(200).optional(),
    permission: z.enum(PERMISSIONS),
  })
  .refine(v => !!v.userId || !!v.username, {
    message: 'userId or username is required',
  });

export const updateShareSchema = z.object({
  permission: z.enum(PERMISSIONS),
});
