import { errorMessage } from '../../../lib/errors.js';

interface CleanupManager {
  executionManager?: { killAllBackground?: (agentId: string) => Promise<number> } | null;
}

/**
 * End of a task run: kill every background command the agent started with
 * `run_command(background: true)` (dev servers, watchers…), so nothing outlives
 * the task that launched it. Best-effort — the runner's max-lifetime reaper is
 * the backstop when this call cannot reach it.
 */
export async function killTaskBackgroundCommands(
  manager: CleanupManager,
  agentId: string,
  label: string
): Promise<void> {
  const exec = manager.executionManager;
  if (!exec?.killAllBackground) return;
  try {
    const killed = await exec.killAllBackground(agentId);
    if (killed > 0) {
      console.log(
        `🧹 [${label}] Killed ${killed} background command(s) of agent ${agentId.slice(0, 8)}`
      );
    }
  } catch (err) {
    console.warn(
      `⚠️ [${label}] Background command cleanup failed for agent ${agentId.slice(0, 8)}: ${errorMessage(err)}`
    );
  }
}
