// ─── Runner-service registry ────────────────────────────────────────────────
//
// Single source of truth mapping each runner-service type to its env-var
// override and default Swarm DNS URL. Both ExecutionManager (HTTP execution
// providers) and llmProviders.createProvider (LLM chat routed through a CLI
// runner) read from this table so adding a new runner service is a one-line
// change instead of editing several parallel lists.

import { runnerCpus, runnerGpus, type RunnerHardware } from '../../lib/runnerHardware.js';

export const RUNNER_SERVICES = {
  claudecode: { envVar: 'CLAUDECODE_SERVICE_URL', defaultUrl: 'http://claudecode-service:8000' },
  sandbox: { envVar: 'SANDBOX_SERVICE_URL', defaultUrl: 'http://sandbox-service:8000' },
  openclaw: { envVar: 'OPENCLAW_SERVICE_URL', defaultUrl: 'http://openclaw-service:8000' },
  hermes: { envVar: 'HERMES_SERVICE_URL', defaultUrl: 'http://hermes-service:8000' },
  opencode: { envVar: 'OPENCODE_SERVICE_URL', defaultUrl: 'http://opencode-service:8000' },
  aider: { envVar: 'AIDER_SERVICE_URL', defaultUrl: 'http://aider-service:8000' },
  codex: { envVar: 'CODEX_SERVICE_URL', defaultUrl: 'http://codex-service:8000' },
  gemini: { envVar: 'GEMINI_SERVICE_URL', defaultUrl: 'http://gemini-service:8000' },
  vibe: { envVar: 'VIBE_SERVICE_URL', defaultUrl: 'http://vibe-service:8000' },
} as const;

export type RunnerServiceType = keyof typeof RUNNER_SERVICES;

/** Only deployment-controlled service names can receive runner credentials. */
export function runnerPools() {
  const hardware = new Map<string, RunnerHardware>();
  for (const entry of (process.env.RUNNER_POOL_HARDWARE || '').split(',')) {
    const [node, profile] = entry.split('=');
    const [cpuId, gpuId] = (profile || '').split('/');
    const cpu = runnerCpus.find(id => id === cpuId);
    const gpu = runnerGpus.find(id => id === gpuId);
    if (cpu && gpu && (cpu !== 'apple-silicon' || gpu === 'apple-silicon'))
      hardware.set(node, { cpu, gpu });
  }
  const pools: { runner: RunnerServiceType; node: string; hardware?: RunnerHardware }[] = [];
  for (const pair of (process.env.RUNNER_NODE_POOLS || '').split(',')) {
    const match = /^([a-z]+)@([a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?)$/.exec(pair.trim());
    const runner = match && resolveRunnerService(match[1]);
    if (runner && match[1] === runner)
      pools.push({ runner, node: match[2], hardware: hardware.get(match[2]) });
  }
  return pools;
}

/**
 * Resolve the base URL for a runner service. Reads process.env at call time
 * (NOT at module load) so the env-read timing matches the previous inline
 * `process.env.X_SERVICE_URL || 'http://x-service:8000'` expressions.
 *
 * Backward-compat: the claudecode runner additionally falls back to the legacy
 * CODER_SERVICE_URL env var (it used to be the only coder backend) before the
 * hard-coded default.
 */
export function runnerServiceUrl(type: RunnerServiceType, node?: string | null): string {
  if (node) {
    if (!runnerPools().some(pool => pool.node === node && pool.runner === type)) {
      throw new Error(`No ${type} runner is configured on ${node}`);
    }
    return `http://${type}-on-${node}:8000`;
  }
  const entry = RUNNER_SERVICES[type];
  return (
    process.env[entry.envVar] ||
    (type === 'claudecode' ? process.env.CODER_SERVICE_URL : undefined) ||
    entry.defaultUrl
  );
}

/**
 * Normalise a runner id to its runner-service key. The id is lowercased so DB
 * rows with legacy casing still resolve, and the deprecated 'coder' alias maps
 * to 'claudecode' (its current runner service). Returns undefined for ids that
 * have no runner service (e.g. LLM-only providers).
 */
export function resolveRunnerService(runnerId: string): RunnerServiceType | undefined {
  const id = String(runnerId || '').toLowerCase();
  const mapped = id === 'coder' ? 'claudecode' : id;
  return Object.hasOwn(RUNNER_SERVICES, mapped) ? (mapped as RunnerServiceType) : undefined;
}

/**
 * Resolve the base URL for a runner id (accepts the 'coder' alias and legacy
 * casing). Returns undefined when the id has no runner service.
 */
export function runnerServiceUrlFor(runnerId: string, node?: string | null): string | undefined {
  const type = resolveRunnerService(runnerId);
  return type ? runnerServiceUrl(type, node) : undefined;
}

export async function runnerHealthy(runner: RunnerServiceType, node?: string | null) {
  try {
    const response = await fetch(`${runnerServiceUrl(runner, node)}/health`, {
      signal: AbortSignal.timeout(2500),
      redirect: 'error',
    });
    await response.body?.cancel();
    return response.ok;
  } catch {
    // Swarm removes the DNS entry when the pool has no running tasks.
    return false;
  }
}
