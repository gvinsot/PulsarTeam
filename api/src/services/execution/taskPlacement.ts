import type { RunnerHardware } from '../../lib/runnerHardware.js';
import type { Agent } from '../database/agents.js';
import { refreshAgent, saveAgent } from '../database/agents.js';
import type { AgentManager } from '../agentManager/index.js';
import {
  resolveRunnerService,
  runnerPools,
  runnerHealthy,
  type RunnerServiceType,
} from './runnerRegistry.js';
import { isCliRunner } from '../runners.js';

function agentRunner(manager: AgentManager, agent: Agent) {
  return resolveRunnerService(
    agent.runner || (manager.resolveLlmConfig?.(agent)?.managesContext ? 'claudecode' : 'sandbox')
  );
}

type TaskPlacement = { runnerNode?: string | null; runnerHardware?: RunnerHardware | null };

export function placementDescription(task: TaskPlacement) {
  return task.runnerHardware
    ? `${task.runnerHardware.cpu} / ${task.runnerHardware.gpu}`
    : task.runnerNode || 'automatic';
}

function matchingNodes(runner: RunnerServiceType | undefined, task: TaskPlacement) {
  const hw = task.runnerHardware;
  return runnerPools()
    .filter(
      pool =>
        pool.runner === runner &&
        (hw
          ? pool.hardware?.cpu === hw.cpu && pool.hardware?.gpu === hw.gpu
          : pool.node === task.runnerNode)
    )
    .map(pool => pool.node);
}

export function supportsTaskPlacement(manager: AgentManager, agent: Agent, task: TaskPlacement) {
  if (!task.runnerHardware && !task.runnerNode) return true;
  return matchingNodes(agentRunner(manager, agent), task).length > 0;
}

export function agentsForTaskPlacement(manager: AgentManager, task: TaskPlacement) {
  if (!task.runnerHardware && !task.runnerNode) return manager.agents;
  return new Map(
    [...manager.agents].filter(([, agent]) => supportsTaskPlacement(manager, agent, task))
  );
}

export async function selectTaskNode(
  runner: RunnerServiceType | undefined,
  task: TaskPlacement,
  previous?: string | null
) {
  if (!task.runnerHardware && !task.runnerNode) return null;
  const nodes = matchingNodes(runner, task);
  if (runner && nodes.length) {
    // Preserve sessions on a healthy matching runner, including when multiple hosts match.
    const ordered =
      previous && nodes.includes(previous)
        ? [previous, ...nodes.filter(node => node !== previous)]
        : nodes;
    for (const node of ordered) {
      if (await runnerHealthy(runner, node)) return node;
    }
  }
  throw new Error(
    `No reachable ${runner || 'compatible'} runner for ${placementDescription(task)}` +
      (nodes.length ? ` (checked: ${nodes.join(', ')})` : ' (no matching pool configured)')
  );
}

/** Called only by the holder of the durable agent/task claim, before workspace or prompt delivery. */
export async function placeTaskRunner(manager: AgentManager, agent: Agent, task: TaskPlacement) {
  await refreshAgent(agent);
  const previous = agent.runnerNode || null;
  const runner = agentRunner(manager, agent);
  const next = await selectTaskNode(runner, task, previous);
  if (previous === next) return;
  // Closing this agent's prior PTY also detaches browser terminals pointing to its old workspace.
  // An absent pool after a redeploy has no reachable session to close.
  if (supportsTaskPlacement(manager, agent, { runnerNode: previous })) {
    if (isCliRunner(agent)) {
      try {
        await manager.executionManager.closeTerminalSession(agent.id);
      } catch (err) {
        // A lost host must not prevent moving the agent to a reachable pool.
        if (!runner || (await runnerHealthy(runner, previous))) throw err;
      }
    }
    // Drop per-agent file trees, workspace debounce and credentials at the old endpoint.
    await manager.executionManager.destroySandbox(agent.id);
  }
  agent.runnerNode = next;
  if (!(await saveAgent(agent))) {
    agent.runnerNode = previous;
    throw new Error('Could not persist the executor runner node');
  }
}
