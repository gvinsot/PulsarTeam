import { getPool } from './connection.js';
import type { Queryable } from './baseSchema.js';

interface ProjectBoard {
  id: string;
  type: 'video_campaign';
  project_id: string;
}

// The project supplies both the display name and the permission boundary.
// Only pass projects returned by getProjectsForUser.
export async function listProjectBoards(projects: { id: string; name: string }[]) {
  const pool = getPool();
  if (!pool || !projects.length) return [];
  const names = new Map(projects.map(p => [p.id, p.name]));
  const { rows } = await pool.query<ProjectBoard>(
    'SELECT id, type, project_id FROM project_boards WHERE project_id = ANY($1::uuid[]) ORDER BY id',
    [[...names.keys()]]
  );
  return rows.map(row => ({ ...row, name: names.get(row.project_id) }));
}

// Direct channel configuration (including MCP) also creates the tab, in the
// same transaction. The unique constraint serializes concurrent first saves.
export async function insertProjectBoard(
  db: Queryable,
  projectId: string,
  type: ProjectBoard['type']
) {
  const { rows } = await db.query<ProjectBoard>(
    `INSERT INTO project_boards (project_id, type) VALUES ($1, $2)
     ON CONFLICT (project_id, type) DO NOTHING RETURNING id, type, project_id`,
    [projectId, type]
  );
  return rows[0];
}

export async function createProjectBoard(
  project: { id: string; name: string },
  type: ProjectBoard['type']
) {
  const pool = getPool();
  if (!pool) throw new Error('Database not connected');
  const board = await insertProjectBoard(pool, project.id, type);
  if (board) return { created: true, board: { ...board, name: project.name } };
  const existing = (await listProjectBoards([project])).find(b => b.type === type);
  return { created: false, board: existing };
}
