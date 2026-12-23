import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { setPool } from '../database/connection.js';
import { createBoard, deleteBoard, getBoardsByUser, updateBoard } from '../database/boards.js';

afterEach(() => {
  setPool(null);
});

test('board CRUD persists through SQL-backed database helpers', async () => {
  const calls: Array<{ sql: string; params?: any[] }> = [];
  setPool({
    query: async (sql: string, params?: any[]) => {
      calls.push({ sql, params });
      if (sql.includes('COALESCE(MAX(position)')) return { rows: [{ next_pos: 4 }] };
      if (sql.includes('INSERT INTO boards')) {
        return {
          rows: [{ id: 'board-1', user_id: params?.[0], name: params?.[1], position: params?.[4] }],
        };
      }
      if (sql.includes('UPDATE boards SET')) {
        return { rows: [{ id: params?.[params.length - 1], name: 'Renamed' }] };
      }
      if (sql.includes('DELETE FROM boards')) return { rowCount: 1 };
      return { rows: [] };
    },
  } as any);

  const created = await createBoard(
    'user-1',
    'Roadmap',
    { columns: [{ id: 'todo', label: 'Todo' }] },
    {},
    'lazy',
    'project-1'
  );
  const updated = await updateBoard(created.id, {
    name: 'Renamed',
    skillLoading: 'eager',
    workflow: { columns: [{ id: 'done', label: 'Done' }] },
  });
  const deleted = await deleteBoard(created.id);

  assert.equal(created.position, 4);
  assert.equal(updated.name, 'Renamed');
  assert.equal(deleted, true);
  const insert = calls.find(call => call.sql.includes('INSERT INTO boards'));
  assert.equal(insert?.params?.[5], 'lazy');
  assert.equal(insert?.params?.[6], 'project-1');
  assert.match(insert?.sql ?? '', /skill_loading AS "skillLoading"/);
  const update = calls.find(call => call.sql.includes('UPDATE boards SET'));
  assert.match(update?.sql ?? '', /skill_loading = \$2/);
  assert.equal(update?.params?.[1], 'eager');
  assert.ok(calls.some(call => call.sql.includes('DELETE FROM boards')));
});

test('getBoardsByUser reads only own and shared boards from the database', async () => {
  let capturedSql = '';
  setPool({
    query: async (sql: string, params?: any[]) => {
      capturedSql = sql;
      assert.deepEqual(params, ['user-1']);
      return {
        rows: [
          { id: 'owned-board', user_id: 'user-1', name: 'Owned', share_permission: null },
          { id: 'shared-board', user_id: 'user-2', name: 'Shared', share_permission: 'edit' },
        ],
      };
    },
  } as any);

  const boards = await getBoardsByUser('user-1');

  assert.equal(boards.length, 2);
  assert.deepEqual(
    boards.map((board: any) => board.id),
    ['owned-board', 'shared-board']
  );
  assert.match(capturedSql, /b\.user_id = \$1/);
  assert.match(capturedSql, /board_shares/);
  assert.doesNotMatch(capturedSql, /b\.is_default = TRUE/);
  assert.doesNotMatch(capturedSql, /'read' AS share_permission/);
});
