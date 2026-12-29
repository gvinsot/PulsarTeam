import { ROOT_TREE_LIMIT } from '../execution/executionProvider.js';
import type { ExecutionManager } from '../execution/executionManager.js';

type Checkout = { project: string | null; projectChangedAt?: string | null };
type Runner = Pick<ExecutionManager, 'listDir'>;
const guides = new WeakMap<Checkout, Checkout & { file: Promise<string | null> }>();

async function detectGuide(tree: string, runner: Runner, id: string): Promise<string | null> {
  // Both runner transports use ls -1F notation. Match exact root names,
  // including links and executable files, but exclude directories.
  const entries = tree.split('\n');
  for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    const matches = (entry: string) =>
      entry === name || entry === name + '@' || entry === name + '*';
    if (entries.some(matches)) return name;
    if (entries.length < ROOT_TREE_LIMIT || entries.includes(name + '/')) continue;

    // A large root can hide the guide beyond the cutoff. Listing a file
    // returns just its name. Never fetch the contents for the prompt.
    const listing = await runner.listDir(id, name).catch(() => '');
    if (matches(listing.trimEnd())) return name;
  }
  return null;
}

/** Freeze the first available listing's decision (including absence) per
 * agent checkout. An inspector refresh can race the first chat or run
 * before the runner has a tree, so share in-flight work and skip cold misses. */
export function rootGuide(
  agent: Checkout & { id: string },
  tree: string | null,
  runner: Runner
): Promise<string | null> | null {
  const { project, projectChangedAt } = agent;
  const cached = guides.get(agent);
  if (cached?.project === project && cached.projectChangedAt === projectChangedAt)
    return cached.file;
  if (!tree) return null;
  const file = detectGuide(tree, runner, agent.id);
  guides.set(agent, { project, projectChangedAt, file });
  return file;
}
