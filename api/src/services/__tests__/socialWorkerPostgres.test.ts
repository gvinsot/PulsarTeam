import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { insertProjectBoard } from '../database/projectBoards.js';
import { schemaMigrationsForTest } from '../database/migrations.js';
import { encryptString, decryptString } from '../../lib/crypto.js';
import * as catalog from '../social/catalog.js';
import * as instagram from '../social/instagram.js';
import * as youtube from '../social/youtube.js';

// Point this at a disposable local postgres. The test uses a separate schema
// and fake providers. Running two workers exercises actual session locks.
test(
  'Postgres campaign survives a lost publication receipt, refreshes idle accounts and accepts new clips',
  {
    skip: !process.env.SOCIAL_TEST_DATABASE,
  },
  async t => {
    process.env.ENCRYPTION_KEY = randomUUID();
    const connectionString = process.env.SOCIAL_TEST_DATABASE;
    const schema = 'social_test_' + randomUUID().replaceAll('-', '');
    const admin = new pg.Pool({ connectionString });
    const pool = new pg.Pool({ connectionString, options: '-c search_path=' + schema });
    t.after(async () => {
      await pool.end();
      await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
      await admin.end();
    });
    await admin.query('CREATE SCHEMA ' + schema);
    await pool.query('CREATE TABLE projects(id uuid PRIMARY KEY)');
    await pool.query(
      'CREATE TABLE boards(id uuid PRIMARY KEY, project_id uuid REFERENCES projects)'
    );
    for (const suffix of ['_social_channels', '_social_channels_project']) {
      const migration = schemaMigrationsForTest.find(m => m.id.endsWith(suffix));
      assert.ok(migration);
      await migration.up(pool);
    }
    const project = randomUUID();
    await pool.query('INSERT INTO projects VALUES($1)', [project]);
    const clips = [
      {
        id: 'first',
        title: 'A clip',
        description: 'Gameplay',
        pageUrl: 'https://example.com/v/',
        videoUrl: 'https://example.com/v.mp4',
        sha256: 'a'.repeat(64),
      },
    ];
    const actions: string[] = [];
    t.mock.module('../social/catalog.js', {
      namedExports: {
        ...catalog,
        loadCatalog: async () => clips,
        loadClipVideo: async () => new Blob(['video']),
      },
    });
    let published = false;
    t.mock.module('../social/instagram.js', {
      namedExports: {
        ...instagram,
        refreshInstagramToken: async () => {
          actions.push('refresh');
          return { accessToken: 'new', expiresIn: 5184000 };
        },
        createInstagramReel: async () => {
          actions.push('create');
          return '42';
        },
        getInstagramReelStatus: async () => (published ? 'PUBLISHED' : 'FINISHED'),
        publishInstagramReel: async () => {
          actions.push('send');
          published = true;
          assert.equal(
            (
              await pool.query(
                "SELECT status FROM social_deliveries WHERE clip_id='first' AND checkpoint IS NOT NULL"
              )
            ).rows[0].status,
            'submitting'
          );
          throw new Error('Receipt lost');
        },
      },
    });
    let googleRevoked = false;
    t.mock.module('../social/youtube.js', {
      namedExports: {
        ...youtube,
        getYouTubePublication: async () => 'published',
        refreshYouTubeToken: async () => {
          actions.push('google-refresh');
          if (googleRevoked) throw new Error('YouTube authorization expired or revoked.');
          return { accessToken: 'ok', expiresIn: 3600 };
        },
        publishYouTube: async (input: {
          accessToken: string;
          saveSession: (uri: string) => Promise<void>;
        }) => {
          assert.equal(input.accessToken, 'ok');
          await input.saveSession('test-session');
          actions.push('upload');
          return { id: 'video1', privacyStatus: 'public' };
        },
      },
    });
    const { runSocialTick } = await import('../social/worker.js');
    const insert = async (env: string, provider: string, credential: string | null) => {
      await pool.query(
        `INSERT INTO social_channels(project_id,environment,provider,catalog_url,interval_hours,enabled,credential)
      VALUES($1,$2,$3,'https://example.com/catalog.json',72,true,$4)`,
        [project, env, provider, credential]
      );
    };
    await insert(
      'prod',
      'instagram',
      encryptString(JSON.stringify({ accessToken: 'seed', accountId: '7' }))
    );
    await insert(
      'prod',
      'youtube',
      encryptString(JSON.stringify({ refreshToken: 'r', clientId: 'c', clientSecret: 's' }))
    );
    await insert('qa', 'instagram', null);
    const tick = () => runSocialTick(pool, 'prod');
    await Promise.all([tick(), tick()]);
    assert.equal(actions.filter(a => a === 'create').length, 1);
    assert.equal(actions.filter(a => a === 'upload').length, 1);
    assert.equal(actions.filter(a => a === 'google-refresh').length, 1);
    const due = () =>
      pool.query("UPDATE social_channels SET next_run_at=now() WHERE environment='prod'");
    await due();
    await tick();
    await due();
    await tick();
    assert.equal(actions.filter(a => a === 'send').length, 1);
    assert.equal(
      (await pool.query("SELECT count(*) AS n FROM social_deliveries WHERE status='published'"))
        .rows[0].n,
      '2'
    );
    await due();
    await tick();
    assert.equal(
      (await pool.query("SELECT count(*) AS n FROM social_channels WHERE last_status='empty'"))
        .rows[0].n,
      '2'
    );
    await runSocialTick(pool, 'qa');
    assert.equal(
      (await pool.query("SELECT last_status FROM social_channels WHERE environment='qa'")).rows[0]
        .last_status,
      'preview'
    );
    await pool.query(
      "UPDATE social_channels SET enabled=false,refresh_at=now() WHERE provider='instagram' AND environment='prod'"
    );
    await tick();
    const { rows } = await pool.query(
      "SELECT credential,refresh_at>now()+interval '28 days' AS renewed FROM social_channels WHERE provider='instagram' AND environment='prod'"
    );
    assert.ok(rows[0].renewed);
    assert.equal(JSON.parse(decryptString(rows[0].credential)).accessToken, 'new');
    clips.push({ ...clips[0], id: 'new', sha256: 'b'.repeat(64) });
    await due();
    await tick();
    assert.equal(actions.filter(a => a === 'upload').length, 2);

    // An installation upgraded from an older build has no YouTube refresh_at.
    // Its paused channel must validate that grant without uploading anything.
    const googleCalls = () => actions.filter(a => a === 'google-refresh').length;
    const googleRow = " WHERE provider='youtube' AND environment='prod'";
    const currentCalls = googleCalls();
    await pool.query('UPDATE social_channels SET enabled=false,refresh_at=NULL' + googleRow);
    googleRevoked = true;
    await tick();
    await tick();
    assert.equal(googleCalls(), currentCalls + 1);
    const failed = await pool.query(
      'SELECT last_status,refresh_at>now() AS deferred FROM social_channels' + googleRow
    );
    assert.equal(failed.rows[0].last_status, 'credentials');
    assert.equal(failed.rows[0].deferred, true);
    googleRevoked = false;
    await pool.query('UPDATE social_channels SET refresh_at=now()' + googleRow);
    await Promise.all([tick(), tick()]);
    await tick();
    assert.equal(googleCalls(), currentCalls + 2);
    const verified = await pool.query(
      "SELECT last_status,credential,refresh_at BETWEEN now()+interval '29 days' AND now()+interval '31 days' AS renewed FROM social_channels" +
        googleRow
    );
    assert.equal(verified.rows[0].renewed, true);
    assert.equal(verified.rows[0].last_status, 'paused');
    assert.deepEqual(JSON.parse(decryptString(verified.rows[0].credential)), {
      refreshToken: 'r',
      clientId: 'c',
      clientSecret: 's',
    });
    assert.equal(actions.filter(a => a === 'upload').length, 2);
    await pool.query(
      "UPDATE social_deliveries SET status='published' WHERE channel_id=(SELECT id FROM social_channels" +
        googleRow +
        ')'
    );
    await pool.query(
      'UPDATE social_channels SET enabled=true,refresh_at=now(),next_run_at=now()' + googleRow
    );
    await tick();
    assert.equal(googleCalls(), currentCalls + 3);
    assert.equal(
      (await pool.query('SELECT last_status FROM social_channels' + googleRow)).rows[0].last_status,
      'empty'
    );
    await pool.query(
      'UPDATE social_channels SET credential=NULL,enabled=false,refresh_at=now()' + googleRow
    );
    await insert(
      'qa',
      'youtube',
      encryptString(JSON.stringify({ refreshToken: 'fixture', clientId: 'c', clientSecret: 's' }))
    );
    await pool.query(
      "UPDATE social_channels SET enabled=false,refresh_at=now() WHERE environment='qa' AND provider='youtube'"
    );
    await runSocialTick(pool, 'qa');
    await tick();
    assert.equal(googleCalls(), currentCalls + 3);
  }
);

test(
  'Postgres migration moves board campaigns onto their project and detaches the losers',
  { skip: !process.env.SOCIAL_TEST_DATABASE },
  async t => {
    const connectionString = process.env.SOCIAL_TEST_DATABASE;
    const schema = 'social_mig_' + randomUUID().replaceAll('-', '');
    const admin = new pg.Pool({ connectionString });
    const pool = new pg.Pool({ connectionString, options: '-c search_path=' + schema });
    t.after(async () => {
      await pool.end();
      await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
      await admin.end();
    });
    await admin.query('CREATE SCHEMA ' + schema);
    await pool.query('CREATE TABLE projects(id uuid PRIMARY KEY)');
    await pool.query(
      'CREATE TABLE boards(id uuid PRIMARY KEY, project_id uuid REFERENCES projects)'
    );
    const migrate = (suffix: string) => {
      const migration = schemaMigrationsForTest.find(m => m.id.endsWith(suffix));
      assert.ok(migration);
      return migration.up(pool);
    };
    await migrate('_social_channels');
    const project = randomUUID();
    const [connected, idle, orphan] = [randomUUID(), randomUUID(), randomUUID()];
    await pool.query('INSERT INTO projects VALUES($1)', [project]);
    await pool.query('INSERT INTO boards VALUES($1,$4),($2,$4),($3,NULL)', [
      connected,
      idle,
      orphan,
      project,
    ]);
    const add = (board: string, credential: string | null) =>
      pool.query(
        `INSERT INTO social_channels(board_id,environment,provider,catalog_url,interval_hours,enabled,credential)
         VALUES($1,'prod','youtube','https://example.com/c.json',48,true,$2)`,
        [board, credential]
      );
    await add(idle, null);
    await add(connected, 'secret');
    await add(orphan, 'other');
    await migrate('_social_channels_project');
    await pool.query(
      `INSERT INTO social_channels(project_id,environment,provider,catalog_url,interval_hours)
       VALUES($1,'prod','instagram','https://example.com/c.json',48)`,
      [project]
    );
    await migrate('_project_boards');
    assert.deepEqual((await pool.query('SELECT project_id, type FROM project_boards')).rows, [
      { project_id: project, type: 'video_campaign' },
    ]);
    const empty = randomUUID();
    await pool.query('INSERT INTO projects VALUES($1)', [empty]);
    const created = await Promise.all(
      [1, 2].map(() => insertProjectBoard(pool, empty, 'video_campaign'))
    );
    assert.equal(created.filter(Boolean).length, 1);
    await pool.query('DELETE FROM projects WHERE id=$1', [empty]);
    assert.equal((await pool.query('SELECT id FROM project_boards')).rowCount, 1);
    const { rows } = await pool.query(
      "SELECT board_id, project_id, enabled, credential FROM social_channels WHERE provider='youtube' ORDER BY credential"
    );
    const byCredential = new Map(rows.map(r => [r.credential, r]));
    assert.deepEqual(byCredential.get('secret'), {
      board_id: null,
      project_id: project,
      enabled: true,
      credential: 'secret',
    });
    assert.equal(byCredential.get(null)?.project_id, null);
    assert.equal(byCredential.get(null)?.enabled, false);
    assert.equal(byCredential.get('other')?.project_id, null);
    assert.equal(byCredential.get('other')?.board_id, orphan);
    // Deleting the original board no longer removes the project campaign.
    await pool.query('DELETE FROM social_channels WHERE board_id=$1', [orphan]);
    await pool.query('DELETE FROM boards WHERE id=$1', [connected]);
    assert.equal(
      (await pool.query('SELECT count(*) AS n FROM social_channels WHERE project_id=$1', [project]))
        .rows[0].n,
      '2'
    );
  }
);
