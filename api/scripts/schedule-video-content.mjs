import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';

const profileSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]{1,80}$/),
    project: z.string().trim().min(1).max(200),
    board: z.string().trim().min(1),
    boardId: z.uuid().optional(),
    projectId: z.uuid().optional(),
    repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
    startingColumn: z.string().min(1).optional(),
    title: z.string().trim().min(1).max(240),
    instructions: z.array(z.string().trim().min(1)).min(1),
  })
  .strict();

function unique(rows, label) {
  if (rows.length > 1)
    throw new Error(`Plusieurs correspondances pour ${label}. Précisez le profil.`);
  return rows[0];
}

// The management MCP returns accessible board IDs. Its create_task operation checks
// the exact project name before writing. Existing rules and tasks carry the joined project.
export async function provision(rawProfile, call, dryRun = false) {
  const profile = profileSchema.parse(rawProfile);
  const marker = `[pulsar-video:${profile.id}]`;
  const description = [marker, ...profile.instructions].join('\n\n');
  if (description.length > 20000) throw new Error('Instructions trop longues pour une tâche.');
  const { boards } = await call('list_boards', {});
  const board = unique(
    boards.filter(
      row =>
        row.name === profile.board &&
        (!profile.boardId || row.id === profile.boardId) &&
        (!profile.projectId || row.project_id === profile.projectId)
    ),
    'le board (boardId ou projectId)'
  );
  if (!board?.project_id) throw new Error('Board accessible rattaché au projet introuvable.');
  const first = profile.startingColumn
    ? unique(
        board.columns.filter(
          col => col.id === profile.startingColumn || col.label === profile.startingColumn
        ),
        'la colonne'
      )
    : board.columns[0];
  const terminal = board.columns.at(-1);
  if (!first || !terminal || first.id === terminal.id)
    throw new Error(
      'Le workflow doit avoir une colonne de départ active et une colonne finale distincte.'
    );
  const recurrence = {
    enabled: true,
    period: 'weekly',
    intervalMinutes: 10080,
    originalStatus: first.id,
    onOverlap: 'skip',
  };
  const { templates } = await call('list_task_templates', { board_id: board.id });
  const belongs = row =>
    row.boardId === board.id &&
    row.project === profile.project &&
    row.repoFullName?.toLowerCase() === profile.repository.toLowerCase();
  const marked = row => row.text?.split('\n').includes(marker);
  let rule = unique(templates.filter(marked), 'la règle');
  if (rule && !belongs(rule))
    throw new Error('La règle existante appartient à un autre projet ou dépôt.');
  if (!rule && templates.some(row => row.title === profile.title))
    throw new Error(
      'Une règle homonyme existe déjà. Vérifiez son identité avant de provisionner la campagne.'
    );
  let action = 'unchanged';
  if (!rule) {
    const candidates = [];
    let offset = 0;
    for (;;) {
      const page = await call('search_tasks', {
        board_id: board.id,
        query: marker,
        limit: 200,
        offset,
      });
      candidates.push(...page.tasks.filter(marked));
      offset += page.tasks.length;
      if (offset >= page.total) break;
      if (!page.tasks.length) throw new Error('Liste de tâches incomplète.');
    }
    let seed = unique(candidates, 'la carte d’initialisation');
    if (seed && (!belongs(seed) || seed.templateId))
      throw new Error('La carte existante appartient à un autre projet, dépôt ou modèle.');
    action = seed ? 'resume' : 'create';
    if (dryRun) return { action, boardId: board.id, startingColumn: first.id };
    if (!seed) {
      // MCP creates an inert card. The adoption card is a setup record in the
      // terminal column so it never blocks the first scheduled run under skip.
      const created = await call('create_task', {
        board_id: board.id,
        project: profile.project,
        repo_full_name: profile.repository,
        status: terminal.id,
        title: `Initialisation — ${profile.title}`,
        task: marker,
        description: `${marker}\n\nInitialisation de la règle éditoriale hebdomadaire.`,
      });
      seed = created.task;
    }
    const scheduled = await call('set_task_recurrence', { task_id: seed.id, recurrence });
    rule = scheduled.template;
    if (!rule?.id) throw new Error('Le serveur n’a pas confirmé la création de la règle.');
  }
  if (
    rule.title !== profile.title ||
    rule.text !== description ||
    Object.entries(recurrence).some(([key, value]) => rule.recurrence?.[key] !== value)
  ) {
    if (action === 'unchanged') action = 'update';
    if (!dryRun) {
      await call('update_task_template', {
        template_id: rule.id,
        title: profile.title,
        description,
        recurrence,
      });
    }
  }
  return { action, boardId: board.id, templateId: rule.id, startingColumn: first.id };
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { 'dry-run': { type: 'boolean', default: false } },
  });
  if (positionals.length !== 1)
    throw new Error('Usage: node api/scripts/schedule-video-content.mjs [--dry-run] <profil.json>');
  const profile = profileSchema.parse(JSON.parse(await readFile(positionals[0], 'utf8')));
  const dryRun = values['dry-run'];
  const base = process.env.PULSARTEAM_URL;
  const key = process.env.PULSARTEAM_MANAGEMENT_KEY;
  if (!base || !key) {
    if (!dryRun)
      throw new Error(
        'Configurez PULSARTEAM_URL et PULSARTEAM_MANAGEMENT_KEY pour le MCP management.'
      );
    console.log(
      JSON.stringify({
        mode: 'offline-preview',
        project: profile.project,
        board: profile.board,
        repository: profile.repository,
        title: profile.title,
        period: 'weekly',
        onOverlap: 'skip',
      })
    );
    return;
  }
  const origin = new URL(base);
  if (
    origin.protocol !== 'https:' ||
    origin.username ||
    origin.password ||
    origin.pathname !== '/' ||
    origin.search ||
    origin.hash
  )
    throw new Error('PULSARTEAM_URL doit être l’origine HTTPS de votre instance.');
  const client = new Client({ name: 'pulsarteam-video-schedule', version: '1.0' });
  try {
    const url = new URL('/api/mcp/management', origin);
    await client.connect(
      new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { Authorization: `Bearer ${key}` }, redirect: 'error' },
      })
    );
    const call = async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      if (result.isError || result.content?.[0]?.type !== 'text')
        throw new Error(`PulsarTeam a refusé ou interrompu ${name}.`);
      return JSON.parse(result.content[0].text);
    };
    const result = await provision(profile, call, dryRun);
    console.log(JSON.stringify({ mode: dryRun ? 'dry-run' : 'apply', ...result }));
  } finally {
    await client.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    // Do not print raw HTTP bodies, request headers or other transport details.
    const message =
      error instanceof Error && error.constructor === Error
        ? error.message
        : 'Échec de configuration ou de connexion. Vérifiez le profil, l’instance et les droits du MCP management.';
    console.error(message);
    process.exitCode = 1;
  });
}
