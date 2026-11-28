import type { Agent } from '../database/agents.js';
import { saveAgent } from '../database/agents.js';
import type { AgentManager } from '../agentManager/index.js';
import { resolveRunnerService, runnerPools } from './runnerRegistry.js';
import { isCliRunner } from '../runners.js';

function agentRunner(manager: AgentManager, agent: Agent) {
  return resolveRunnerService(
    agent.runner || (manager.resolveLlmConfig?.(agent)?.managesContext ? 'claudecode' : 'sandbox')
  );
}

export function supportsTaskNode(manager: AgentManager, agent: Agent, node?: string | null) {
  if (!node) return true;
  const runner = agentRunner(manager, agent);
  return runnerPools().some(pool => pool.node === node && pool.runner === runner);
}

export function agentsForTaskNode(manager: AgentManager, node?: string | null) {
  if (!node) return manager.agents;
  return new Map([...manager.agents].filter(([, agent]) => supportsTaskNode(manager, agent, node)));
}

/** Called only by the holder of the durable agent/task claim, before workspace or prompt delivery. */
export async function placeTaskRunner(manager: AgentManager, agent: Agent, node?: string | null) {
  const next = node || null;
  if (!supportsTaskNode(manager, agent, next)) throw new Error(`Runner unavailable on ${next}`);
  const previous = agent.runnerNode || null;
  if (previous === next) return;
  // Closing this agent's prior PTY also detaches browser terminals pointing to its old workspace.
  // An absent pool after a redeploy has no reachable session to close.
  if (supportsTaskNode(manager, agent, previous)) {
    if (isCliRunner(agent)) await manager.executionManager.closeTerminalSession(agent.id);
    // Drop per-agent file trees, workspace debounce and credentials at the old endpoint.
    await manager.executionManager.destroySandbox(agent.id);
  }
  agent.runnerNode = next;
  if (!(await saveAgent(agent))) {
    agent.runnerNode = previous;
    throw new Error('Could not persist the executor runner node');
  }
}
