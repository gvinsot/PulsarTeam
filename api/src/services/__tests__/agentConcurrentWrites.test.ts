/**
 * Two API processes writing the same agent (docs/adr/0002-ecritures-concurrentes-agents.md).
 *
 * Runs on PGlite (Postgres compiled to WebAssembly, in process) with the real
 * schema and migrations: the guarantee rests on a trigger and on conditional
 * writes, which a fake `query()` would only restate.
 *
 * An "instance" is one set of in-memory agents, as `getAllAgents` returns them.
 * `legacySave` is the statement of the API version before `agents.version`.
 */
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import type { Pool } from 'pg';
import { setPool } from '../database/connection.js';
import { ensureBaseSchema, type Queryable } from '../database/baseSchema.js';
import {
  runMigrations,
  runSchemaMigrations,
  schemaMigrationsForTest,
} from '../database/migrations.js';
import {
  getAllAgents,
  refreshAgent,
  saveAgent,
  setAgentSyncListener,
  type Agent,
  type AgentSyncEvent,
} from '../database/agents.js';
import { AgentManager } from '../agentManager/index.js';
import { effectiveCredentials, restrictedToolRefusal } from '../security/externalRunProfile.js';

const db = new PGlite();
let events: AgentSyncEvent[] = [];
let id = '';

const message = (content: string, minute = 0) => ({
  role: 'user',
  content,
  timestamp: `2026-12-29T10:${String(minute).padStart(2, '0')}:00.000Z`,
});
const contents = (agent: Agent) =>
  (agent.conversationHistory as { content: string }[]).map(m => m.content);

async function instance(): Promise<Agent> {
  const agent = (await getAllAgents()).find(a => a.id === id);
  assert.ok(agent);
  return agent;
}

async function stored() {
  const { rows } = await db.query<{ data: Agent; version: number; owner_id: string | null }>(
    'SELECT data, version, owner_id FROM agents WHERE id = $1',
    [id]
  );
  return rows[0];
}

/** Two containers have two addresses; PGlite is always on loopback, so a
 * setting stands in.
 * Without `from`, the trigger cannot tell which process is writing. */
async function legacySave(agent: Agent, from = '') {
  await db.query(`SELECT set_config('test.writer', $1, false)`, [from]);
  await db.query(
    `INSERT INTO agents (id, data, owner_id, board_id, updated_at)
     VALUES ($1, $2, $3, $4, NOW())
     ON CONFLICT (id) DO UPDATE SET data = $2, owner_id = $3, board_id = $4, updated_at = NOW()`,
    [agent.id, JSON.stringify(agent), agent.ownerId || null, agent.boardId || null]
  );
}

before(async () => {
  // PGlite's query() matches pg's for everything these modules use.
  setPool(db as unknown as Pool);
  await ensureBaseSchema(db as unknown as Queryable);
  await runSchemaMigrations(db as unknown as Queryable);
  await db.query(`SET application_name = 'pulsarteam-api-test'`);
  assert.equal(
    (await db.query<{ writer: string | null }>('SELECT agent_writer() AS writer')).rows[0].writer,
    null
  );
  await db.query(`CREATE OR REPLACE FUNCTION agent_writer() RETURNS TEXT LANGUAGE sql STABLE AS
    $$ SELECT NULLIF(current_setting('test.writer', true), '') $$`);
});

after(async () => {
  setAgentSyncListener(null);
  setPool(null);
  await db.close();
});

beforeEach(async () => {
  events = [];
  setAgentSyncListener(event => events.push(event));
  id = randomUUID();
  await saveAgent({
    id,
    name: 'Dev',
    description: 'original',
    instructions: 'original',
    project: 'acme/one',
    skills: ['a'],
    credentials: { SHARED: 'old' },
    conversationHistory: [message('hello')],
    actionLogs: [],
    runnerSessions: {},
    projectContexts: {},
    metrics: { totalMessages: 10, lastActiveAt: null },
  } as Parameters<typeof saveAgent>[0]);
});

test('two instances editing different fields both keep their change', async () => {
  const [one, two] = [await instance(), await instance()];
  one.description = 'edited by one';
  two.instructions = 'edited by two';
  assert.equal(await saveAgent(one), true);
  assert.equal(await saveAgent(two), true);

  const { data } = await stored();
  assert.equal(data.description, 'edited by one');
  assert.equal(data.instructions, 'edited by two');
  // The stale instance refreshed its own copy on the way.
  assert.equal(two.description, 'edited by one');
  assert.deepEqual(
    events.flatMap(e => e.conflicts),
    []
  );
});

test('simultaneous saves from two instances are both kept', async () => {
  const [one, two] = [await instance(), await instance()];
  one.description = 'edited by one';
  two.instructions = 'edited by two';
  assert.deepEqual(await Promise.all([saveAgent(one), saveAgent(two)]), [true, true]);
  const { data } = await stored();
  assert.equal(data.description, 'edited by one');
  assert.equal(data.instructions, 'edited by two');
});

test('same field: the last write wins and is reported without its value', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const [one, two] = [await instance(), await instance()];
  one.credentials = { SHARED: 'secret-one', ONE: '1' };
  two.credentials = { SHARED: 'secret-two', TWO: '2' };
  await saveAgent(one);
  await saveAgent(two);

  assert.deepEqual((await stored()).data.credentials, { SHARED: 'secret-two', ONE: '1', TWO: '2' });
  assert.deepEqual(events.at(-1)?.conflicts, ['credentials']);
  const logged = warn.mock.calls.map(call => call.arguments.join(' ')).join('\n');
  assert.match(logged, /credentials/);
  assert.doesNotMatch(logged, /secret/);
});

test('lists keep both additions and removals, counters add up', async () => {
  const [one, two] = [await instance(), await instance()];
  one.skills = ['a', 'b'];
  one.conversationHistory?.push(message('from one', 1));
  one.metrics = { totalMessages: 11, lastActiveAt: '2026-12-29T10:01:00Z' };
  two.skills = [];
  const own = message('from two', 2);
  two.conversationHistory?.push(own);
  two.metrics = { totalMessages: 13, lastActiveAt: null };
  await saveAgent(one);
  await saveAgent(two);

  const { data } = await stored();
  assert.deepEqual(data.skills, ['b']);
  assert.deepEqual(contents(data).sort(), ['from one', 'from two', 'hello']);
  assert.deepEqual(data.metrics, { totalMessages: 14, lastActiveAt: '2026-12-29T10:01:00Z' });
  assert.ok(
    two.conversationHistory?.includes(own),
    'entries held by running code stay the same object'
  );
});

test('a compaction elsewhere keeps the message added here, after the summary', async () => {
  const one = await instance();
  one.conversationHistory?.push(message('recent', 1));
  await saveAgent(one);
  const two = await instance();
  one.conversationHistory = [message('summary'), ...(one.conversationHistory ?? []).slice(1)];
  two.conversationHistory?.push(message('new', 2));
  await saveAgent(one);
  await saveAgent(two);
  assert.deepEqual(contents((await stored()).data), ['summary', 'recent', 'new']);
});

test('a repo switch elsewhere parks the message added here with its repo', async () => {
  const [one, two] = [await instance(), await instance()];
  one.project = 'acme/two';
  one.projectContexts = { 'acme/one': { conversationHistory: one.conversationHistory } };
  one.conversationHistory = [message('about two', 1)];
  two.conversationHistory?.push(message('about one', 2));
  await saveAgent(one);
  await saveAgent(two);

  const { data } = await stored();
  assert.equal(data.project, 'acme/two');
  assert.deepEqual(contents(data), ['about two']);
  const parked = (data.projectContexts as Record<string, Agent>)['acme/one'];
  assert.deepEqual(contents(parked), ['hello', 'about one']);
});

test('an external run and a normal conversation are never mixed', async () => {
  const [one, two] = [await instance(), await instance()];
  one.securityProfile = { mode: 'external', taskId: 't1' };
  one.conversationHistory = [message('untrusted', 1)];
  two.conversationHistory?.push(message('private', 2));
  await saveAgent(one);
  await saveAgent(two);
  assert.deepEqual(contents((await stored()).data), ['untrusted']);
  assert.deepEqual(contents(two), ['untrusted']);
  assert.ok(two.securityProfile, 'the restrictions come with the conversation');
  assert.deepEqual(events.at(-1)?.conflicts, ['conversationHistory']);
});

const external = { mode: 'external', taskId: 't1', since: '2026-12-29T10:00:00Z' };
const switchedAt = '2026-12-29T10:01:00Z';

function assertConfinedAfterSwitch(agent: Agent) {
  assert.equal(agent.project, 'acme/two');
  assert.equal(agent.projectChangedAt, switchedAt);
  assert.deepEqual(agent.securityProfile, external);
  assert.deepEqual(effectiveCredentials(agent), {});
  assert.ok(restrictedToolRefusal(agent, 'mcp_call', []));
  assert.deepEqual(agent.conversationHistory, []);
  assert.deepEqual(agent.runnerSessions, {});
  assert.equal(agent.loadedSkills, undefined);
  assert.equal(agent._compactionArmed, undefined);
}

for (const first of ['profile', 'project']) {
  test(`independent project and external profile edits survive both saves (${first} first)`, async () => {
    const [project, profile] = [await instance(), await instance()];
    project.project = 'acme/two';
    project.projectChangedAt = switchedAt;
    project.conversationHistory = [];
    profile.securityProfile = external;
    profile.conversationHistory = [];
    const [older, newer] = first === 'profile' ? [profile, project] : [project, profile];
    assert.equal(await saveAgent(older), true);
    assert.equal(await saveAgent(newer), true);
    assertConfinedAfterSwitch(newer);
    assertConfinedAfterSwitch((await stored()).data);
    assert.equal(await saveAgent(older), true);
    assertConfinedAfterSwitch(older);
    assertConfinedAfterSwitch((await stored()).data);
  });
}

test('refresh starts an empty context when neither side has the merged repo and profile', async () => {
  const [project, profile] = [await instance(), await instance()];
  project.project = 'acme/two';
  project.projectChangedAt = switchedAt;
  project.conversationHistory = [message('private')];
  project.runnerSessions = { cli: 'private' };
  project.loadedSkills = { taskId: null, ids: ['private'] };
  project._compactionArmed = true;
  profile.securityProfile = external;
  profile.conversationHistory = [message('untrusted')];
  profile.runnerSessions = { cli: 'untrusted' };
  await saveAgent(profile);
  await refreshAgent(project);
  assertConfinedAfterSwitch(project);
  assert.ok(events.at(-1)?.conflicts.includes('conversationHistory'));
  assert.deepEqual(project.projectContexts, {});
  await saveAgent(project);
  assertConfinedAfterSwitch((await stored()).data);
});

test('a concurrent profile removal cannot undo a new restriction, and is reported', async () => {
  const confined = await instance();
  confined.securityProfile = { ...external, taskId: 'previous' };
  await saveAgent(confined);
  const normal = await instance();
  delete normal.securityProfile;
  normal.conversationHistory = [message('private')];
  confined.securityProfile = external;
  confined.conversationHistory = [message('untrusted')];
  await saveAgent(confined);
  await saveAgent(normal);
  assert.deepEqual(normal.securityProfile, external);
  assert.deepEqual(contents(normal), ['untrusted']);
  assert.ok(events.at(-1)?.conflicts.includes('securityProfile'));
  assert.deepEqual((await stored()).data.securityProfile, external);
  // An intentional exit from the current profile is still possible.
  delete normal.securityProfile;
  normal.conversationHistory = [];
  await saveAgent(normal);
  assert.equal((await stored()).data.securityProfile, undefined);
});

for (const legacy of ['project', 'profile']) {
  test(`legacy ${legacy} edit preserves the other instance's context boundary`, async () => {
    const [project, profile] = [await instance(), await instance()];
    project.project = 'acme/two';
    project.projectChangedAt = switchedAt;
    project.conversationHistory = [message('private')];
    profile.securityProfile = external;
    profile.conversationHistory = [message('untrusted')];
    const [old, current] = legacy === 'project' ? [project, profile] : [profile, project];
    await saveAgent(current);
    await legacySave(old);
    assertConfinedAfterSwitch((await stored()).data);
    await refreshAgent(current);
    assertConfinedAfterSwitch(current);
    assert.ok(events.at(-1)?.unversionedWrite);
    assert.ok(events.at(-1)?.overwritten.includes('conversationHistory'));
  });
}

test('conflicting external profiles keep the last writer and report only the field', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const [one, two] = [await instance(), await instance()];
  one.securityProfile = { ...external, taskId: 'private-task-one' };
  two.securityProfile = { ...external, taskId: 'private-task-two' };
  one.conversationHistory = [message('private-one')];
  two.conversationHistory = [message('private-two')];
  await saveAgent(one);
  await saveAgent(two);
  const { data } = await stored();
  assert.deepEqual(data.securityProfile, two.securityProfile);
  assert.deepEqual(contents(data), ['private-two']);
  const logged = warn.mock.calls.map(call => call.arguments.join(' ')).join('\n');
  assert.match(logged, /securityProfile/);
  assert.doesNotMatch(logged, /private/);
});

test('a stale legacy profile removal loses to a new external task', async () => {
  const old = await instance();
  old.securityProfile = { ...external, taskId: 'previous' };
  await legacySave(old);
  const current = await instance();
  current.securityProfile = external;
  current.conversationHistory = [message('untrusted')];
  await saveAgent(current);

  delete old.securityProfile;
  old.conversationHistory = [message('private')];
  await legacySave(old);
  const { data } = await stored();
  assert.deepEqual(data.securityProfile, external);
  assert.deepEqual(contents(data), ['untrusted']);
  await refreshAgent(current);
  assert.ok(events.at(-1)?.overwritten.includes('securityProfile'));
});

test('saves of one instance never conflict with each other', async () => {
  const agent = await instance();
  const { version } = await stored();
  const saves = ['1', '2', '3', '4'].map(value => {
    agent.description = value;
    return saveAgent(agent);
  });
  assert.deepEqual(await Promise.all(saves), [true, true, true, true]);
  assert.equal((await stored()).data.description, '4');
  assert.equal((await stored()).version, version + 2, 'waiting saves are written once');
  assert.deepEqual(events, []);
});

test('a write from the previous API version is detected and its edit kept', async () => {
  const [old, current] = [await instance(), await instance()];
  const { version } = await stored();
  old.description = 'edited by the old version';
  await legacySave(old);
  assert.equal((await stored()).version, version + 1);

  current.instructions = 'edited by the new version';
  await saveAgent(current);
  const { data } = await stored();
  assert.equal(data.description, 'edited by the old version');
  assert.equal(data.instructions, 'edited by the new version');
  assert.equal(events.at(-1)?.unversionedWrite, true);
  assert.deepEqual(events.at(-1)?.overwritten, []);
});

test('the previous API version cannot revert a field it did not change', async () => {
  const owner = randomUUID();
  await db.query(`INSERT INTO users (id, username, password) VALUES ($1::uuid, $1::text, 'x')`, [
    owner,
  ]);
  const [old, current] = [await instance(), await instance()];
  current.instructions = 'new';
  current.ownerId = owner;
  current.conversationHistory?.push(message('new', 1));
  await saveAgent(current);

  // Its copy still has everything as it was. Two writes: the second must not
  // mistake the restored values for its own.
  old.description = 'old one';
  await legacySave(old);
  old.description = 'old two';
  await legacySave(old);

  const row = await stored();
  assert.equal(row.data.description, 'old two');
  assert.equal(row.data.instructions, 'new');
  assert.equal(row.data.ownerId, owner);
  assert.equal(row.owner_id, owner);
  assert.deepEqual(contents(row.data), ['hello', 'new']);
});

test('a value replaced by the previous API version is reported, list entries recovered', async () => {
  const [old, current] = [await instance(), await instance()];
  current.instructions = 'new';
  current.conversationHistory?.push(message('from new', 1));
  await saveAgent(current);
  old.instructions = 'old';
  old.conversationHistory?.push(message('from old', 2));
  await legacySave(old);

  await refreshAgent(current);
  assert.equal(current.instructions, 'old');
  assert.deepEqual(contents(current).sort(), ['from new', 'from old', 'hello']);
  assert.deepEqual([...(events.at(-1)?.overwritten ?? [])].sort(), [
    'conversationHistory',
    'instructions',
  ]);
});

for (const [label, b, c] of [
  ['told apart', 'b', 'c'],
  ['not identified', '', ''],
]) {
  test(`two old instances taking turns do not revert each other (${label})`, async () => {
    const [oldB, oldC, current] = [await instance(), await instance(), await instance()];
    oldB.instructions = 'edited by old B';
    await legacySave(oldB, b);
    await refreshAgent(current);
    current.description = 'edited by new API';
    await saveAgent(current);
    oldC.role = 'edited by old C';
    await legacySave(oldC, c);
    // And back: B still has neither C's edit nor the new API's.
    oldB.name = 'renamed by old B';
    await legacySave(oldB, b);
    oldC.voice = 'set by old C';
    await legacySave(oldC, c);

    await refreshAgent(current);
    for (const agent of [current, (await stored()).data]) {
      assert.equal(agent.instructions, 'edited by old B');
      assert.equal(agent.description, 'edited by new API');
      assert.equal(agent.role, 'edited by old C');
      assert.equal(agent.name, 'renamed by old B');
      assert.equal(agent.voice, 'set by old C');
    }
  });
}

test('two old instances editing the same field: last write wins and is reported', async () => {
  const [oldB, oldC, current] = [await instance(), await instance(), await instance()];
  oldB.instructions = 'from B';
  await legacySave(oldB, 'b');
  oldC.instructions = 'from C';
  await legacySave(oldC, 'c');
  await refreshAgent(current);
  assert.equal(current.instructions, 'from C');
  assert.deepEqual(events.at(-1)?.overwritten, ['instructions']);
});

test('an old instance cannot lift the confinement another old instance set', async () => {
  const [oldB, oldC] = [await instance(), await instance()];
  oldB.securityProfile = external;
  oldB.conversationHistory = [message('untrusted')];
  await legacySave(oldB, 'b');
  oldC.role = 'edited by old C';
  oldC.conversationHistory?.push(message('private'));
  await legacySave(oldC, 'c');
  const { data } = await stored();
  assert.deepEqual(data.securityProfile, external);
  assert.deepEqual(contents(data), ['untrusted']);
  assert.equal(data.role, 'edited by old C');
});

test('an identified old instance can put back a former value without a report', async () => {
  const [old, current] = [await instance(), await instance()];
  for (const project of ['acme/two', 'acme/one', 'acme/two']) {
    old.project = project;
    await legacySave(old, 'b');
    assert.equal((await stored()).data.project, project);
  }
  await refreshAgent(current);
  assert.deepEqual(events.at(-1)?.overwritten, []);
});

test('an unidentified return to a former value is never dropped silently', async () => {
  const [old, current] = [await instance(), await instance()];
  old.instructions = 'changed';
  await legacySave(old);
  old.instructions = 'original';
  await legacySave(old);
  await refreshAgent(current);
  assert.equal(current.instructions, 'changed');
  assert.deepEqual(events.at(-1)?.overwritten, ['instructions']);
});

test('an old instance restarted under the same address does not revert newer values', async () => {
  const [old, current] = [await instance(), await instance()];
  old.description = 'before restart';
  await legacySave(old, 'b');
  current.instructions = 'loaded at restart';
  await saveAgent(current);
  const restarted = await instance();
  current.instructions = 'after restart';
  await saveAgent(current);
  restarted.role = 'edited after restart';
  await legacySave(restarted, 'b');
  const { data } = await stored();
  assert.equal(data.instructions, 'after restart');
  assert.equal(data.role, 'edited after restart');
});

test('the history of past values is bounded and a revert beyond it is reported', async () => {
  const [old, current] = [await instance(), await instance()];
  current.instructions = 'new';
  await saveAgent(current);
  // Versions only move one by one: make the recorded value old instead.
  await db.query('UPDATE agent_past_values SET version = -5000 WHERE agent_id = $1', [id]);
  while ((await stored()).version % 200 !== 0) {
    await db.query('UPDATE agents SET version = version + 1 WHERE id = $1', [id]);
  }
  const { rows } = await db.query('SELECT field, hash FROM agent_past_values WHERE agent_id = $1', [
    id,
  ]);
  assert.deepEqual(rows, [{ field: 'instructions', hash: '*' }]);
  old.role = 'edited';
  await legacySave(old, 'b');
  await refreshAgent(current);
  assert.deepEqual(events.at(-1)?.overwritten, ['instructions']);
});

test('what the trigger remembers contains no value and goes with the agent', async () => {
  const old = await instance();
  old.credentials = { SHARED: 'secret-two' };
  await legacySave(old, 'b');
  const memory = async () =>
    JSON.stringify([
      (await db.query('SELECT * FROM agent_writer_copies WHERE agent_id = $1', [id])).rows,
      (await db.query('SELECT * FROM agent_past_values WHERE agent_id = $1', [id])).rows,
    ]);
  assert.match(await memory(), /credentials/);
  assert.doesNotMatch(await memory(), /secret|original/);
  await db.query('DELETE FROM agents WHERE id = $1', [id]);
  assert.equal(await memory(), '[[],[]]');
});

test('rows written before writers were told apart stay protected after the upgrade', async () => {
  const fresh = new PGlite();
  const queryable = fresh as unknown as Queryable;
  const upgrade = schemaMigrationsForTest.findIndex(m => m.id === '202612290003_agent_writers');
  await ensureBaseSchema(queryable);
  await runMigrations(queryable, schemaMigrationsForTest.slice(0, upgrade));
  // Added by a later migration; the current code reads it.
  await fresh.query('ALTER TABLE agents ADD COLUMN unversioned_reported INTEGER');
  await fresh.query(`SET application_name = 'pulsarteam-api-test'`);
  setPool(fresh as unknown as Pool);
  try {
    await saveAgent({ id, name: 'Dev', instructions: 'original', project: 'acme/one' } as Agent);
    const [oldB, oldC, current] = [await instance(), await instance(), await instance()];
    current.description = 'edited by new API';
    await saveAgent(current);
    oldB.instructions = 'edited by old B';
    await fresh.query('UPDATE agents SET data = $2 WHERE id = $1', [id, JSON.stringify(oldB)]);
    await refreshAgent(current);
    current.description = 'edited again';
    current.securityProfile = external;
    await saveAgent(current);

    await runMigrations(queryable, schemaMigrationsForTest);
    oldC.role = 'edited by old C';
    await fresh.query('UPDATE agents SET data = $2 WHERE id = $1', [id, JSON.stringify(oldC)]);
    await refreshAgent(current);
    assert.equal(current.description, 'edited again');
    assert.equal(current.role, 'edited by old C');
    assert.deepEqual(current.securityProfile, external);
    // C's base predates the history: its value cannot be recognised as stale,
    // so it wins, but never silently.
    assert.equal(current.instructions, 'original');
    assert.ok(events.at(-1)?.overwritten.includes('instructions'));
  } finally {
    setPool(db as unknown as Pool);
    await fresh.close();
  }
});

/** The current API writes `instructions`, then an old instance replaces it. */
async function legacyConflict() {
  const [old, current] = [await instance(), await instance()];
  current.instructions = 'secret from current';
  await saveAgent(current);
  old.instructions = 'secret from legacy';
  await legacySave(old);
  events = [];
  return { old, current };
}
const reported = () => events.map(e => [e.unversionedWrite, e.overwritten]);

for (const first of ['save', 'refresh'] as const) {
  test(`an instance started after a legacy conflict reports it once (${first} first)`, async t => {
    const warn = t.mock.method(console, 'warn', () => {});
    await legacyConflict();
    const restarted = await instance();
    if (first === 'refresh') await refreshAgent(restarted);
    restarted.role = 'edited after restart';
    assert.equal(await saveAgent(restarted), true);
    await refreshAgent(restarted);
    assert.deepEqual(reported(), [[true, ['instructions']]]);
    const logged = warn.mock.calls.map(call => call.arguments.join(' ')).join('\n');
    assert.match(logged, /older API version, conflicts: instructions/);
    assert.doesNotMatch(logged, /secret/);

    // Stored along with the report: the next start has nothing left to say.
    await saveAgent(await instance());
    assert.equal(events.length, 1);
  });
}

test('a legacy conflict is reported again when the instance stopped before saving', async () => {
  await legacyConflict();
  await refreshAgent(await instance());
  await saveAgent(await instance());
  await saveAgent(await instance());
  assert.deepEqual(reported(), [
    [true, ['instructions']],
    [true, ['instructions']],
  ]);
});

test('an acknowledged conflict is still reported to an instance that was running', async () => {
  const { current } = await legacyConflict();
  await saveAgent(await instance());
  events = [];
  await refreshAgent(current);
  assert.deepEqual(reported(), [[true, ['instructions']]]);
});

test('an unreported conflict survives plain SQL and later legacy writes', async () => {
  const { old } = await legacyConflict();
  await db.query('UPDATE agents SET version = version + 1 WHERE id = $1', [id]);
  old.role = 'edited by legacy';
  await legacySave(old);
  await saveAgent(await instance());
  assert.deepEqual(reported(), [[true, ['instructions']]]);

  // Once reported, the next legacy write starts a new list.
  old.voice = 'set by legacy';
  await legacySave(old);
  await saveAgent(await instance());
  assert.equal(events.length, 1);
});

test('AgentManager reports a legacy conflict when it starts, in the stored action log', async () => {
  await legacyConflict();
  const io = { to: () => io, emit: () => {} };
  const start = async () => {
    const manager = new AgentManager(io, null, null, null);
    await manager.loadFromDatabase();
    const agent = manager.agents.get(id);
    assert.ok(agent);
    return agent;
  };
  const entries = (agent: Agent) =>
    JSON.stringify(agent.actionLogs).match(/Conflicts with an older API version: instructions/g);
  const agent = await start();
  assert.equal(entries(agent)?.length, 1);
  await saveAgent(agent);
  assert.equal(entries((await stored()).data)?.length, 1);
  assert.equal(entries(await start())?.length, 1);
});

test('a manual SQL update is taken literally and detected', async () => {
  const agent = await instance();
  agent.description = 'edited';
  await saveAgent(agent);
  await db.query(`SET application_name = 'psql'`);
  await db.query(
    `UPDATE agents SET data = jsonb_set(data, '{description}', '"original"') WHERE id = $1`,
    [id]
  );
  await db.query(`SET application_name = 'pulsarteam-api-test'`);
  await refreshAgent(agent);
  assert.equal(agent.description, 'original');
});

test('an owner deleted elsewhere is cleared instead of blocking every save', async () => {
  const owner = randomUUID();
  await db.query(`INSERT INTO users (id, username, password) VALUES ($1::uuid, $1::text, 'x')`, [
    owner,
  ]);
  const agent = await instance();
  agent.ownerId = owner;
  await saveAgent(agent);
  await db.query('DELETE FROM users WHERE id = $1', [owner]);
  agent.description = 'edited';
  assert.equal(await saveAgent(agent), true);
  assert.equal(agent.ownerId, null);
  assert.equal((await stored()).data.description, 'edited');
});

test('a late save does not bring a deleted agent back', async () => {
  const agent = await instance();
  await db.query('DELETE FROM agents WHERE id = $1', [id]);
  assert.equal(await saveAgent(agent), false);
  assert.equal(await stored(), undefined);
  assert.equal(events.at(-1)?.deleted, true);
});

test('AgentManager records conflicts in the action log and drops deleted agents', async () => {
  const emitted: string[] = [];
  const io = { to: () => io, emit: (event: string) => emitted.push(event) };
  const manager = new AgentManager(io, null, null, null);
  await manager.loadFromDatabase();
  const held = manager.agents.get(id);
  assert.ok(held);

  const other = await instance();
  other.description = 'elsewhere';
  await saveAgent(other);
  held.description = 'here';
  await saveAgent(held);
  const { data } = await stored();
  assert.equal(data.description, 'here');
  assert.match(JSON.stringify(data.actionLogs), /Changed in two API instances.*description/);

  await db.query('DELETE FROM agents WHERE id = $1', [id]);
  await saveAgent(held);
  assert.equal(manager.agents.has(id), false);
});
