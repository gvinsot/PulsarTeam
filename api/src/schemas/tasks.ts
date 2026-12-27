import { z } from 'zod';
import { reasoningEffortSchema } from './reasoningEffort.js';

import { runnerPools } from '../services/execution/runnerRegistry.js';

import { MAX_TASK_DEPENDENCIES } from '../lib/taskDependencies.js';
import { runnerCpus, runnerGpus } from '../lib/runnerHardware.js';

export const runnerHardwareSchema = z
  .object({ cpu: z.enum(runnerCpus), gpu: z.enum(runnerGpus) })
  .strict()
  .refine(
    ({ cpu, gpu }) => cpu !== 'apple-silicon' || gpu === 'apple-silicon',
    'An Apple Silicon CPU requires an Apple Silicon GPU'
  );

export const taskDependenciesSchema = z
  .array(
    z.object({
      taskId: z.string().uuid().toLowerCase(),
      requiredStatus: z.string().min(1).max(100),
      appliesTo: z.string().min(1).max(100).nullable().default(null),
    })
  )
  .max(MAX_TASK_DEPENDENCIES)
  .refine(deps => new Set(deps.map(d => d.taskId)).size === deps.length, 'Duplicate dependency');

/** The same dependency as MCP tools take it. Steps accept a column label or id. */
export const mcpDependenciesSchema = z
  .array(
    z.object({
      task_id: z.string().uuid().toLowerCase().describe('Full UUID of a task of the same board.'),
      required_status: z
        .string()
        .min(1)
        .max(100)
        .describe('Column that task must have reached (or a later one).'),
      applies_to: z
        .string()
        .min(1)
        .max(100)
        .nullable()
        .optional()
        .describe('Only block in this column of the dependent task. Default: every column.'),
    })
  )
  .max(MAX_TASK_DEPENDENCIES);

export type McpDependencyInput = z.infer<typeof mcpDependenciesSchema>;

/** Fields common to task creation (both doors) and PUT /tasks/:id. */
export const taskPlacementSchema = z.object({
  dependencies: taskDependenciesSchema.optional(),
  reasoningEffort: reasoningEffortSchema.nullable().optional(),
  runnerHardware: runnerHardwareSchema.nullable().optional(),
  runnerNode: z
    .string()
    .max(40)
    .refine(node => runnerPools().some(pool => pool.node === node), 'Unknown runner node')
    .nullable()
    .optional(),
});

const optionalString = (max: number) => z.string().max(max).optional().nullable();

export const reorderTasksSchema = z.object({
  orderedIds: z
    .array(z.string().uuid().toLowerCase())
    .min(1)
    .max(2000)
    .refine(ids => new Set(ids).size === ids.length, 'Duplicate task id'),
});

// PUT /tasks/:id — task updates are partial; only fields present are applied.
// Unknown keys are stripped; every known field is bounded.
export const updateTaskSchema = taskPlacementSchema.extend({
  title: optionalString(2000),
  description: optionalString(20000),
  column: optionalString(100),
  boardId: z.string().uuid().nullable().optional(),
  agentId: z.string().uuid().nullable().optional(),
  type: optionalString(50),
  taskType: optionalString(50),
  priority: optionalString(50),
  dueDate: optionalString(50),
  position: z.number().int().optional(),
  isManual: z.boolean().optional(),
  recurrence: z.any().optional(),
  repoFullName: optionalString(300),
  repoProvider: optionalString(50),
  secondaryRepos: z
    .array(
      z.union([
        z.string().max(300),
        z
          .object({
            provider: z.string().max(50).optional(),
            fullName: z.string().max(300),
          })
          .passthrough(),
      ])
    )
    .max(10)
    .optional(),
  storagePath: optionalString(500),
  storageProvider: optionalString(50),
});

/**
 * Body of PUT /tasks/:id once `validateBody(updateTaskSchema)` has run — the
 * body type is inferred from the schema that validates it, so the two cannot
 * drift. Same pattern applies to every other schema in this folder.
 */
export type UpdateTaskBody = z.infer<typeof updateTaskSchema>;

/**
 * Body of PUT /tasks/templates/:id — editing a recurring RULE.
 *
 * Deliberately narrower than `updateTaskSchema`: a rule has no column, no
 * assignee and no position, and its repo/storage targets are inherited by every
 * run from the moment they are spawned, so they are edited on the task side.
 * `recurrence: { enabled: false }` is the documented way to stop the rule.
 */
export const updateTemplateSchema = z.object({
  title: optionalString(2000),
  description: optionalString(20000),
  recurrence: z
    .object({
      enabled: z.boolean().optional(),
      period: z.string().max(50).optional(),
      intervalMinutes: z
        .number()
        .int()
        .min(1)
        .max(60 * 24 * 365)
        .optional(),
      originalStatus: optionalString(100),
      historyRetentionDays: z.number().int().min(0).max(3650).nullable().optional(),
      keepLastOccurrences: z.number().int().min(0).max(1000).nullable().optional(),
      onOverlap: z.enum(['skip', 'spawn']).optional(),
    })
    .optional(),
});

export type UpdateTemplateBody = z.infer<typeof updateTemplateSchema>;

export const bulkMoveSchema = z.object({
  taskIds: z.array(z.string().uuid()).min(1).max(2000),
  boardId: z.string().uuid(),
  column: z.string().min(1).max(100).optional(),
});

export const idParamsSchema = z.object({
  id: z.string().uuid(),
});

/** Body of POST /tasks/:id/comments — one comment on the task's thread. */
export const addTaskCommentSchema = z.object({
  text: z.string().trim().min(1).max(20000),
});
