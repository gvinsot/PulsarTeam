/**
 * RoleRouter — automatic agent-role selection for workflow actions.
 *
 * A run_agent / assign_agent action can set role === AUTO_ROLE ('__auto__')
 * instead of a fixed role. When it does, `resolveAutoRole` asks the
 * admin-configured Role Router (settings.roleRouterLlmConfigId) to classify the
 * task into the best-fit role among the roles actually available on the task's
 * board.
 *
 * The Role Router is a DECISION model (provider 'decision', System One protocol,
 * see ../decisionModel.ts), not a chat LLM: it returns a typed choice among
 * opaque option ids with a probability distribution, so the answer is always
 * one of the offered roles and the task text is passed as data (state), never
 * as part of an instruction prompt.
 *
 * On any failure (no model configured, model deleted, not a decision model,
 * service error, invalid answer, no eligible role) this THROWS. The caller (ActionExecutor.executeAction)
 * turns the throw into an { error } result so WorkflowEngine marks the task in
 * error with the message — which also stops the chain and prevents the
 * on_enter / condition retry from re-invoking the LLM in a loop.
 */

import { agentsForTaskPlacement } from '../execution/taskPlacement.js';
import { getSettings } from '../configManager.js';
import { isExternalTask } from '../../lib/taskTrust.js';
import { getLlmConfig } from '../database.js';
import { decideChoice } from '../decisionModel.js';
import { isInTaskScope } from './agentSelector.js';

const ROLE_DESC_MAX_CHARS = 300;

/**
 * Collect the distinct roles of agents eligible to act on this task, keyed by
 * role, with a short description sourced from one agent's instructions (used to
 * help the LLM disambiguate similarly-named roles).
 *
 * The board is a fence (same rule as AgentSelector): only roles staffed on the
 * task's own board are offered — a task never routes to another board's agent.
 */
function _collectAvailableRoles(
  agents: Map<any, any>,
  ownerId: string | null,
  boardId: string | null
) {
  const roleMap = new Map<string, { agents: string[]; description: string }>();
  for (const a of agents.values()) {
    if (a.enabled === false) continue;
    if (!isInTaskScope(a, boardId, ownerId)) continue;
    const role = (a.role || '').trim();
    if (!role) continue;
    let entry = roleMap.get(role);
    if (!entry) {
      entry = { agents: [], description: '' };
      roleMap.set(role, entry);
    }
    entry.agents.push(a.name || a.id);
    if (!entry.description && a.instructions) {
      entry.description = String(a.instructions)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, ROLE_DESC_MAX_CHARS);
    }
  }
  return roleMap;
}

/**
 * Resolve an automatic role for a task.
 *
 * @param {Object} task     - the task (needs id, boardId, text/title, taskType, priority, project)
 * @param {Object} context  - { agentManager, ownerId }
 * @returns {Promise<string>} the chosen role (guaranteed to be one of the
 *   available roles). Throws on any failure.
 */
export async function resolveAutoRole(task: any, { agentManager, ownerId }: any): Promise<string> {
  const boardId = task.boardId || null;
  const roleMap = _collectAvailableRoles(
    agentsForTaskPlacement(agentManager, task),
    ownerId || null,
    boardId
  );
  const roles = [...roleMap.keys()];

  if (roles.length === 0) {
    throw new Error(
      'Automatic role selection: no eligible agent role is available — add an agent to this board (or check it is enabled) and retry.'
    );
  }
  // Nothing to route when a single role exists — use it without an LLM call so
  // the workflow keeps working even before the Role Router LLM is configured.
  if (roles.length === 1) {
    console.log(
      `[RoleRouter] task="${task.id}": only one role available ("${roles[0]}") — using it without LLM.`
    );
    return roles[0];
  }

  const settings = await getSettings();
  const llmConfigId = (settings.roleRouterLlmConfigId || '').toString().trim();
  if (!llmConfigId) {
    throw new Error(
      'Automatic role selection is enabled on this action, but no "Workflow Role Router" decision model is configured in Admin Settings.'
    );
  }
  const cfg = await getLlmConfig(llmConfigId);
  if (!cfg) {
    throw new Error(
      `Automatic role selection: the configured Role Router model (id=${llmConfigId}) no longer exists — pick another one in Admin Settings.`
    );
  }
  if (cfg.provider !== 'decision') {
    throw new Error(
      `Automatic role selection: the configured Role Router "${cfg.name}" is not a decision model — pick a decision model in Admin Settings.`
    );
  }

  // One criterion per role. The role name is always part of the criterion so
  // two roles whose agents share (or lack) instructions stay distinguishable.
  const criteria = roles.map(r => {
    const desc = roleMap.get(r)?.description;
    return `Agent role "${r}"${desc ? `: ${desc}` : ''}`;
  });
  const state = {
    // An external task's title is written outside the organisation, like its
    // text; both are passed as classification data only.
    title: isExternalTask(task) ? '' : task.title || '',
    description: task.text || '',
    taskType: task.taskType || '',
    priority: task.priority || '',
  };
  const instructions = [
    'Choose the single agent role best suited to carry out this task.',
    task.project ? `Project: ${task.project}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  let decision: Awaited<ReturnType<typeof decideChoice>>;
  try {
    decision = await decideChoice(cfg, state, instructions, criteria);
  } catch (err) {
    throw new Error(
      `Automatic role selection: the Role Router decision model (${cfg.model}) failed — ${err instanceof Error ? err.message : 'decision failed'}.`
    );
  }
  const picked = roles[decision.index];
  if (!picked) {
    throw new Error('Automatic role selection: the Role Router selected an unknown role.');
  }

  console.log(
    `[RoleRouter] task="${task.id}": routed to role "${picked}" (of ${roles.length}) via decision model ${cfg.model} (confidence ${decision.confidence.toFixed(3)})`
  );
  return picked;
}
