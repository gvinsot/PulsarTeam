import { execFile } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import { promisify } from 'util';
import { buildRepoCloneUrl } from './repoUrl.js';
import { assertAllowedCloneUrl } from './execution/cloneUrlGuard.js';
import { errorMessage } from '../lib/errors.js';

/**
 * Server-side git mirrors of agent projects, so Code Index can index them.
 *
 * ── Why ──────────────────────────────────────────────────────────────────────
 * Code Index runs inside the API process, but agent workspaces live on runner
 * containers (`/projects/<owner>/<repo>` there). `ensure_indexed` on that path
 * therefore always failed ("outside allowed roots" / "does not exist"), and the
 * prompts tell every agent to call it first. When the folder is not on this
 * host and the call carries an agent context, the API now keeps a shallow
 * clone of the agent's CURRENT project under `root/<owner>/<repo>` (fetched
 * with the agent's own GitHub credentials) and indexes that instead.
 *
 * ── What it is not ───────────────────────────────────────────────────────────
 * A mirror of the remote default branch: unpushed or uncommitted changes in
 * the runner workspace are not in it. The tool output says so.
 *
 * ── Access ───────────────────────────────────────────────────────────────────
 * Only the agent's own project can be mirrored (the project assignment is the
 * authorization, and cloning a private repo also needs the agent's token).
 * Mirrors are shared between agents of the same project; `canAccess` keeps
 * every other caller (other projects, users of the REST routes) out of them.
 *
 * The token never touches argv, the URL or `.git/config`: it is passed as an
 * `http.extraHeader` through GIT_CONFIG_* environment variables for the single
 * git invocation that needs it.
 */

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 180_000;
/** A mirror fetched less than this long ago is reused as is (bursts of ensure_indexed). */
const DEFAULT_REFRESH_INTERVAL_MS = 30_000;
/** `owner/repo` as GitHub names it; also keeps `..` and separators out of the mirror path. */
const FULL_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export interface MirrorAgent {
  id: string;
  boardId?: string | null;
  project?: string | null;
}

export interface MirrorDeps {
  getAgent: (agentId: string) => Promise<MirrorAgent | null>;
  getCredentials: (agent: MirrorAgent) => Promise<{ token: string } | null>;
  /** Run git; rejects on a non-zero exit. Overridable in tests. */
  runGit?: (args: string[], env: NodeJS.ProcessEnv) => Promise<string>;
  now?: () => number;
  refreshIntervalMs?: number;
}

export interface MirrorResult {
  folder: string;
  project: string;
  /** False when a recent fetch was reused. */
  refreshed: boolean;
}

/** Normalize a requested path or repo name to a candidate project name. */
function projectCandidate(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/?projects\//, '')
    .replace(/^\/+|\/+$/g, '');
  return trimmed ? trimmed.toLowerCase() : null;
}

/** True when `requested` names `project` (full `owner/repo` or just `repo`). */
export function matchesProject(project: string, requested: string | null): boolean {
  if (!requested) return false;
  const full = project.toLowerCase();
  return requested === full || requested === full.split('/')[1];
}

async function defaultRunGit(args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    env,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
  });
  return stdout;
}

export class CodeIndexMirror {
  readonly root: string;
  private deps: MirrorDeps;
  private runGit: (args: string[], env: NodeJS.ProcessEnv) => Promise<string>;
  private now: () => number;
  private refreshIntervalMs: number;
  private lastRefresh = new Map<string, number>();
  private inFlight = new Map<string, Promise<void>>();

  constructor(root: string, deps: MirrorDeps) {
    this.root = path.resolve(root);
    this.deps = deps;
    this.runGit = deps.runGit || defaultRunGit;
    this.now = deps.now || Date.now;
    this.refreshIntervalMs = deps.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS;
  }

  /** The `owner/repo` a folder under the mirror root belongs to, or null. */
  projectOf(folder: string): string | null {
    const relative = path.relative(this.root, path.resolve(folder));
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
    const [owner, repo] = relative.split(path.sep);
    return owner && repo ? `${owner}/${repo}` : null;
  }

  /**
   * Whether a caller may read an index rooted at `rootPath`. Non-mirror folders
   * are not this module's business (true). A mirror is readable only by an agent
   * whose current project is the mirrored one.
   */
  async canAccess(agentId: string | null, rootPath: string): Promise<boolean> {
    const mirrored = this.projectOf(rootPath);
    if (!mirrored) return true;
    if (!agentId) return false;
    const agent = await this.deps.getAgent(agentId);
    return Boolean(agent?.project && agent.project.toLowerCase() === mirrored.toLowerCase());
  }

  /**
   * Resolve the agent's project from the requested path/name, then clone or
   * fast-forward its mirror. Throws a message meant for the agent when the
   * request does not name its current project or git fails.
   */
  async ensure(
    agentId: string,
    { requestedPath, repoName }: { requestedPath?: string | null; repoName?: string | null }
  ): Promise<MirrorResult> {
    const agent = await this.deps.getAgent(agentId);
    const project = agent?.project?.trim();
    if (!agent || !project) {
      throw new Error(
        'This folder is not on the Code Index server and the agent has no current project to mirror: use shell search (grep/rg/find) instead.'
      );
    }
    if (!FULL_NAME_RE.test(project) || project.split('/').some(part => /^\.+$/.test(part))) {
      throw new Error(
        `Project "${project}" is not a GitHub "owner/repo" name; Code Index cannot mirror it.`
      );
    }
    const requested = [projectCandidate(requestedPath), projectCandidate(repoName)].filter(
      (value): value is string => Boolean(value)
    );
    if (requested.length && !requested.some(candidate => matchesProject(project, candidate))) {
      throw new Error(
        `Code Index can only mirror your current project "${project}" (path "/projects/${project}"); ` +
          'other folders are not visible to it: use shell search for them.'
      );
    }

    const folder = path.join(this.root, ...project.split('/'));
    let refreshed = false;
    const last = this.lastRefresh.get(folder);
    if (last === undefined || this.now() - last >= this.refreshIntervalMs) {
      await this.refresh(agent, project, folder);
      refreshed = true;
    }
    return { folder, project, refreshed };
  }

  /** Clone or update one mirror; concurrent callers share the same git run. */
  private async refresh(agent: MirrorAgent, project: string, folder: string): Promise<void> {
    const pending = this.inFlight.get(folder);
    if (pending) return pending;
    const run = this.fetchMirror(agent, project, folder).finally(() =>
      this.inFlight.delete(folder)
    );
    this.inFlight.set(folder, run);
    return run;
  }

  private async fetchMirror(agent: MirrorAgent, project: string, folder: string): Promise<void> {
    const url = buildRepoCloneUrl(project);
    assertAllowedCloneUrl(url, project);
    if (!url) throw new Error(`Cannot build a clone URL for "${project}"`);

    let credentials: { token: string } | null = null;
    try {
      credentials = await this.deps.getCredentials(agent);
    } catch (error) {
      // A revoked connection must not stop public repos from being mirrored.
      console.warn(`Code index mirror: no git credentials for ${project}: ${errorMessage(error)}`);
    }
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    if (credentials?.token) {
      const basic = Buffer.from(`x-access-token:${credentials.token}`).toString('base64');
      env.GIT_CONFIG_COUNT = '1';
      env.GIT_CONFIG_KEY_0 = 'http.extraHeader';
      env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${basic}`;
    }

    try {
      const hasClone = await fs
        .stat(path.join(folder, '.git'))
        .then(stat => stat.isDirectory())
        .catch(() => false);
      if (hasClone) {
        await this.runGit(
          ['-C', folder, 'fetch', '--depth', '1', '--no-tags', 'origin', 'HEAD'],
          env
        );
        await this.runGit(['-C', folder, 'reset', '--hard', '--quiet', 'FETCH_HEAD'], env);
        await this.runGit(['-C', folder, 'clean', '-fdq'], env);
      } else {
        // Clone next to the target and rename, so a failed clone never leaves a
        // half-written folder that a later call would take for a mirror.
        await fs.mkdir(path.dirname(folder), { recursive: true });
        const tmp = `${folder}.tmp-${process.pid}-${this.now()}`;
        await fs.rm(tmp, { recursive: true, force: true });
        try {
          await this.runGit(
            ['clone', '--depth', '1', '--single-branch', '--no-tags', '--quiet', url, tmp],
            env
          );
          await fs.rm(folder, { recursive: true, force: true });
          await fs.rename(tmp, folder);
        } finally {
          await fs.rm(tmp, { recursive: true, force: true });
        }
      }
    } catch (error) {
      throw new Error(
        `Could not mirror "${project}" on the Code Index server (${errorMessage(error).split('\n')[0]}). ` +
          (credentials ? '' : 'No GitHub connection is attached to this agent or its board. ') +
          'Use shell search (grep/rg/find) for this task.',
        { cause: error }
      );
    }
    this.lastRefresh.set(folder, this.now());
  }
}
