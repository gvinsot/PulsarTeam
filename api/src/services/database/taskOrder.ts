import type { Pool } from 'pg';
import type { TaskScope } from '../../lib/taskAccess.js';

type OrderedTask = TaskScope & { id: string };

/** Read only access keys, in the requested order, even for very large cards. */
export async function getOrderTargets(pool: Pool, orderedIds: string[]) {
  const result = await pool.query<OrderedTask>(
    `SELECT t.id, t.board_id AS "boardId", t.agent_id AS "agentId"
       FROM unnest($1::uuid[]) WITH ORDINALITY AS requested(id, ordinal)
       JOIN tasks t ON t.id = requested.id
      WHERE t.deleted_at IS NULL AND t.is_template IS NOT TRUE
      ORDER BY requested.ordinal`,
    [orderedIds]
  );
  return result.rows;
}

/**
 * Check the authorized snapshot again under row locks, acquired in stable
 * order for concurrent drags. A move, transfer or deletion invalidates the
 * whole batch. No pool connection stays checked out during authorization.
 */
export async function applyTaskOrder(pool: Pool, targets: OrderedTask[]) {
  const result = await pool.query(
    `WITH locked AS (
       SELECT t.id, requested.ordinal - 1 AS pos
         FROM unnest($1::uuid[], $2::uuid[], $3::uuid[]) WITH ORDINALITY
              AS requested(id, board_id, agent_id, ordinal)
         JOIN tasks t ON t.id = requested.id
        WHERE t.deleted_at IS NULL AND t.is_template IS NOT TRUE
          AND t.board_id IS NOT DISTINCT FROM requested.board_id
          AND t.agent_id IS NOT DISTINCT FROM requested.agent_id
        ORDER BY t.id FOR UPDATE OF t
     )
     UPDATE tasks SET position = locked.pos, updated_at = NOW()
       FROM locked
      WHERE tasks.id = locked.id AND (SELECT count(*) FROM locked) = cardinality($1::uuid[])`,
    [targets.map(t => t.id), targets.map(t => t.boardId), targets.map(t => t.agentId)]
  );
  return result.rowCount === targets.length;
}
