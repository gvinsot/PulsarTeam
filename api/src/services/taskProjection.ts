import type { Task, TaskRow } from './database/tasks.js';
import {
  parseFieldProjection,
  projectionIncludesField,
  type FieldProjection,
  type ProjectionPreset,
} from '../lib/projection.js';

export const TASK_LIST_OMIT_FIELDS = ['history'] as const;

export const TASK_PROJECTION_PRESETS: Record<string, ProjectionPreset> = {
  list: { omit: TASK_LIST_OMIT_FIELDS },
  summary: { omit: ['history', 'commits'] },
  detail: {},
};

export function parseTaskProjection(
  query: Record<string, unknown>,
  defaultView: string | null = 'detail'
): FieldProjection {
  return parseFieldProjection(query, TASK_PROJECTION_PRESETS, defaultView);
}

export function defaultTaskListProjection(): FieldProjection {
  return parseTaskProjection({ view: 'list' }, 'list');
}

// Keep this exhaustive so new TaskRow fields can't silently disappear on
// reload. Project aliases come from the join. Internal execution state stays
// out of the list, and large JSON fields can be skipped by the projection.
type TaskColumn = Exclude<keyof TaskRow, '_project_id' | '_project_name'>;
const TASK_LIST_COLUMNS = {
  id: true,
  agent_id: true,
  text: true,
  title: true,
  status: true,
  board_id: true,
  assignee: true,
  task_type: true,
  priority: true,
  due_date: true,
  source: true,
  recurrence: true,
  commits: 'commits',
  history: 'history',
  comments: 'comments',
  error: true,
  error_from_status: true,
  execution_status: true,
  completed_action_idx: true,
  action_running: true,
  action_running_agent_id: true,
  action_running_mode: true,
  pending_on_enter: true,
  is_manual: true,
  is_template: true,
  template_id: true,
  occurrence_seq: true,
  position: true,
  environment: true,
  repo_provider: true,
  repo_full_name: true,
  secondary_repos: true,
  storage_provider: true,
  runner_node: true,
  runner_hardware: true,
  storage_path: true,
  deleted_at: true,
  deleted_by: true,
  created_at: true,
  updated_at: true,
  completed_at: true,
  started_at: true,
  human_viewed_at: true,
  reasoning_effort: true,
  dependencies: true,
  trust_level: true,
  security_flags: 'securityFlags',
  storage_changes: 'storageChanges',
  action_heartbeat_at: false,
  resume_transition_idx: false,
  commit_run: false,
  column_entered_at: false,
  column_timer: false,
} satisfies Record<TaskColumn, boolean | keyof Task>;

export function taskSelectColumns(projection: FieldProjection): string {
  return Object.entries(TASK_LIST_COLUMNS)
    .filter(
      ([, field]) =>
        field === true || (typeof field === 'string' && projectionIncludesField(projection, field))
    )
    .map(([column]) => `t.${column}`)
    .join(',\n           ');
}
