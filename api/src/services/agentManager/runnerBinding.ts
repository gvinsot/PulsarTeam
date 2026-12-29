// ─── Binding an agent to the runner that will execute its task ───────────────
import { getActiveTaskForExecutor, getTaskByActionRunningAgent } from '../database.js';
import { resolveReasoningEffort } from '../../schemas/reasoningEffort.js';
import { resolveAgentGitCredentials } from '../execution/agentWorkspace.js';
import type { LiveAgent } from './types.js';

export async function bindAgentRunner(manager: any, agent: LiveAgent): Promise<void> {
  if (!manager.executionManager?.bindAgent || !agent?.id) return;
  const llmConfig = manager.resolveLlmConfig?.(agent) || {};
  const task =
    (await getTaskByActionRunningAgent(agent.id)) ?? (await getActiveTaskForExecutor(agent.id));
  llmConfig.reasoningEffort = resolveReasoningEffort(
    task?.reasoningEffort,
    llmConfig.reasoningEffort
  );
  const providerType = agent.runner || (llmConfig.managesContext ? 'claudecode' : 'sandbox');
  const gitCreds = await resolveAgentGitCredentials(agent);
  manager.executionManager.bindAgent(agent.id, providerType, {
    ownerId: agent.ownerId || null,
    gitCredentials: gitCreds,
    permissions: agent.permissions || null,
    llmConfig: agent.llmConfigId || llmConfig.reasoningEffort ? llmConfig : null,
  });
}
