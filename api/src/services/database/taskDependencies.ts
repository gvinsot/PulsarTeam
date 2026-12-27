import { getPool } from './connection.js';
import {
  normalizeDependencies,
  type DependencyTarget,
  type TaskDependency,
} from '../../lib/taskDependencies.js';

/**
 * Current column of the given tasks, live cards only. Throws on a query error:
 * callers must not mistake "could not read" for "nothing blocks".
 */
export async function getDependencyTargets(
  taskIds: string[]
): Promise<Map<string, DependencyTarget>> {
  const pool = getPool();
  if (!pool || taskIds.length === 0) return new Map();
  const { rows } = await pool.query<{ id: string; board_id: string | null; status: string }>(
    `SELECT id, board_id, status FROM tasks
      WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL AND is_template IS NOT TRUE`,
    [taskIds]
  );
  return new Map(rows.map(r => [r.id, { id: r.id, boardId: r.board_id, status: r.status }]));
}

/** Every dependency declared on a board, keyed by the blocked task. */
export async function getBoardDependencyEdges(
  boardId: string
): Promise<Map<string, TaskDependency[]>> {
  const pool = getPool();
  if (!pool) return new Map();
  const { rows } = await pool.query<{ id: string; dependencies: unknown }>(
    `SELECT id, dependencies FROM tasks
      WHERE board_id = $1 AND deleted_at IS NULL AND dependencies <> '[]'::jsonb`,
    [boardId]
  );
  return new Map(rows.map(r => [r.id, normalizeDependencies(r.dependencies)]));
}
