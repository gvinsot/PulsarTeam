import type { LiveAgent } from './types.js';
import type { AgentManager } from './index.js';
// ─── Agent CRUD: create, update, delete, resetInstructionsByRole ─────────────
import { v4 as uuidv4 } from 'uuid';
import { saveAgent, deleteAgentFromDb } from '../database.js';
import { AGENT_TEMPLATES } from '../../data/templates.js';

const AGENT_UPDATE_FIELDS = [
  'name',
  'role',
  'description',
  'instructions',
  'temperature',
  'maxTokens',
  'contextLength',
  'ragDocuments',
  'skills',
  'skillLoading',
  'pinnedSkills',
  'mcpServers',
  'mcpAuth',
  'handoffTargets',
  'color',
  'icon',
  'project',
  'isLeader',
  'isVoice',
  'isReasoning',
  'voice',
  'voiceMode',
  'ttsVoiceId',
  'ttsEnabled',
  'enabled',
  'costPerInputToken',
  'costPerOutputToken',
  'llmConfigId',
  'reasoningEffort',
  'maxToolRounds',
  'ownerId',
  'boardId',
  'permissions',
  'credentials',
  'runner',
  'toolHooks',
];

const LLM_FIELDS = ['llmConfigId', 'reasoningEffort'];

// Fields that define how a batch member runs. These are propagated to every
// member in the same batch; runtime state (history, sessions, metrics, tasks)
// remains per-agent.
const BATCH_SHARED_FIELDS = new Set(AGENT_UPDATE_FIELDS);
const BATCH_CLONE_FIELDS = [...AGENT_UPDATE_FIELDS.filter(field => field !== 'name'), 'template'];

function _batchBaseName(name: string): string {
  return (name || 'Unnamed Agent').replace(/\s+#\d+$/, '');
}

function _cloneJson(value: any): any {
  if (value === undefined || value === null) return value;
  return JSON.parse(JSON.stringify(value));
}

function _batchMemberConfigFromAgent(
  agent: LiveAgent,
  batchId: string,
  batchIndex: number,
  name: string
): any {
  const config: any = { name, batchId, batchIndex };
  for (const field of BATCH_CLONE_FIELDS) {
    if (agent[field] !== undefined) config[field] = _cloneJson(agent[field]);
  }
  return config;
}

// Serialize manual switches, including bulk updates, for each agent. Awaiting
// preparation prevents a later task from observing a repo that is not ready.
const projectSwitches = new WeakMap<object, Promise<void>>();

export async function waitForProjectSwitch(agent: object | undefined): Promise<void> {
  if (!agent) return;
  while (projectSwitches.has(agent)) await projectSwitches.get(agent);
}

async function switchProjectContext(
  manager: any,
  agent: LiveAgent,
  project: string | null
): Promise<void> {
  const previous = projectSwitches.get(agent) || Promise.resolve();
  const pending = previous
    .catch(() => {})
    .then(async () => {
      if (agent.project === project) return;
      // Reject revoked credentials before stopping a live agent. Clearing a
      // repository needs no GitHub access and must remain possible after revocation.
      const { getGitHubCredentialsForAgent } = await import('../../routes/github.js');
      const creds =
        manager.executionManager && project
          ? await getGitHubCredentialsForAgent(agent.id, agent.boardId || null)
          : null;
      manager.stopAgent(agent.id);
      agent.projectSwitching = true;
      manager._emit('agent:updated', manager._sanitize(agent));
      try {
        if (manager.executionManager) {
          const { buildRepoCloneUrl } = await import('../repoUrl.js');
          if (project) {
            const url = buildRepoCloneUrl(project);
            if (!url) throw new Error(`Invalid repository: ${project}`);
            await manager.executionManager.switchProject(agent.id, project, url, creds);
          } else {
            await manager.executionManager.ensureProject(agent.id, null, null, creds);
          }
        }
        manager._switchProjectContext(agent, agent.project, project);
        agent.project = project;
        agent.projectChangedAt = project ? new Date().toISOString() : null;
      } finally {
        agent.projectSwitching = false;
        await saveAgent(agent);
        manager._emit('agent:updated', manager._sanitize(agent));
      }
    });
  projectSwitches.set(agent, pending);
  try {
    await pending;
  } finally {
    if (projectSwitches.get(agent) === pending) projectSwitches.delete(agent);
  }
}

/** @this {import('./index.js').AgentManager} */
export const crudMethods = {
  async create(this: AgentManager, config: any): Promise<any> {
    if (this.llmConfigs?.get(config.llmConfigId)?.provider === 'decision') {
      throw new Error('Decision models can only be used in board decision actions');
    }
    const id = uuidv4();
    const agent = {
      id,
      batchId: config.batchId || null,
      batchIndex: config.batchIndex ?? null,
      name: config.name || 'Unnamed Agent',
      role: config.role || 'general',
      description: config.description || '',
      instructions: config.instructions || 'You are a helpful AI assistant.',
      status: 'idle',
      currentTask: null,
      temperature: config.temperature !== undefined ? config.temperature : 0.7,
      maxTokens: config.maxTokens ?? 128000,
      contextLength: config.contextLength ?? 0,
      ragDocuments: config.ragDocuments || [],
      skills: config.skills || [],
      skillLoading: config.skillLoading ?? null,
      pinnedSkills: config.pinnedSkills || [],
      mcpServers: config.mcpServers || [],
      mcpAuth: config.mcpAuth || {},
      conversationHistory: [],
      runnerSessions: {},
      actionLogs: [],
      currentThinking: '',
      metrics: {
        totalMessages: 0,
        totalTokensIn: 0,
        totalTokensOut: 0,
        lastActiveAt: null,
        errors: 0,
      },
      handoffTargets: config.handoffTargets || [],
      project: config.project || null,
      projectChangedAt: config.project ? new Date().toISOString() : null,
      projectContexts: {},
      enabled: config.enabled !== undefined ? config.enabled : true,
      isLeader: config.isLeader || config.isVoice || false,
      isVoice: config.isVoice || false,
      isReasoning: config.isReasoning || false,
      voice: config.voice || 'alloy',
      voiceMode: config.voiceMode || (config.isVoice ? 'realtime' : null),
      ttsVoiceId: config.ttsVoiceId || null,
      ttsEnabled: config.ttsEnabled || false,
      template: config.template || null,
      costPerInputToken: config.costPerInputToken ?? null,
      costPerOutputToken: config.costPerOutputToken ?? null,
      llmConfigId: config.llmConfigId || null,
      reasoningEffort: config.reasoningEffort ?? null,
      maxToolRounds: config.maxToolRounds ?? null,
      ownerId: config.ownerId || null,
      boardId: config.boardId || null,
      permissions: config.permissions || null,
      credentials: config.credentials || {},
      runner: config.runner || null,
      toolHooks: config.toolHooks || null,
      color: config.color || this._randomColor(),
      icon: config.icon || '🤖',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    this.agents.set(id, agent);
    // saveAgent writes the owner_id / board_id columns from the agent object —
    // no dedicated UPDATE needed on top of it.
    await saveAgent(agent);
    this._emit('agent:created', this._sanitize(agent));
    return this._sanitize(agent);
  },

  /**
   * Create N agents sharing the same configuration and a common batchId.
   * Names get suffixed with `#1`, `#2`, … so each agent stays addressable
   * individually (chat, tasks, runner sessions are all per-agent). The UI
   * collapses a batch into a single card with a member dropdown.
   */
  async createBatch(this: AgentManager, config: any, size: number): Promise<any[]> {
    const batchId = uuidv4();
    const baseName = (config.name || 'Unnamed Agent').replace(/\s+#\d+$/, '');
    const created: any[] = [];
    for (let i = 1; i <= size; i++) {
      const memberConfig = {
        ...config,
        name: `${baseName} #${i}`,
        batchId,
        batchIndex: i,
      };
      // Avoid the route layer re-triggering batch creation when create() is
      // called for each member.
      delete memberConfig.batchSize;
      const agent = await this.create(memberConfig);
      created.push(agent);
    }
    return created;
  },

  /**
   * Convert an existing agent into a batch while keeping the original agent
   * as member #1. Runtime state stays on that original agent; newly-created
   * members receive only the shared configuration.
   */
  async convertToBatch(this: AgentManager, id: string, size: number): Promise<any[] | null> {
    const agent = this.agents.get(id);
    if (!agent) return null;
    if (agent.isVoice) {
      throw new Error('Voice agents cannot be converted to a batch');
    }

    const totalSize = Math.max(2, Math.min(50, Number(size) || 2));
    const existingMembers = agent.batchId
      ? Array.from(this.agents.values())
          .filter(candidate => candidate.batchId === agent.batchId)
          .sort((a, b) => (a.batchIndex || 0) - (b.batchIndex || 0))
      : [];

    if (existingMembers.length >= totalSize) {
      return existingMembers.map(member => this._sanitize(member));
    }

    const batchId = agent.batchId || uuidv4();
    const baseName = _batchBaseName((existingMembers[0] || agent).name);
    const members = existingMembers.length > 0 ? existingMembers : [agent];

    if (!agent.batchId) {
      agent.batchId = batchId;
      agent.batchIndex = 1;
      agent.name = `${baseName} #1`;
      agent.updatedAt = new Date().toISOString();
      await saveAgent(agent);
      this._emit('agent:updated', this._sanitize(agent));
    }

    const created: any[] = members.map(member => this._sanitize(member));
    const startIndex = members.length + 1;
    for (let i = startIndex; i <= totalSize; i++) {
      const memberConfig = _batchMemberConfigFromAgent(agent, batchId, i, `${baseName} #${i}`);
      const newAgent = await this.create(memberConfig);
      created.push(newAgent);
    }

    return created;
  },

  async update(this: AgentManager, id: string, updates: any): Promise<any> {
    if (this.llmConfigs?.get(updates.llmConfigId)?.provider === 'decision') {
      throw new Error('Decision models can only be used in board decision actions');
    }
    const agent = this.agents.get(id);
    if (!agent) return null;

    const targets = agent.batchId
      ? Array.from(this.agents.values())
          .filter(candidate => candidate.batchId === agent.batchId)
          .sort((a, b) => (a.batchIndex || 0) - (b.batchIndex || 0))
      : [agent];
    const batchBaseName = updates.name !== undefined ? _batchBaseName(updates.name) : null;
    let selectedResult: any = null;

    for (const target of targets) {
      const effectiveUpdates: any = agent.batchId
        ? Object.fromEntries(
            Object.entries(updates).filter(([key]) => BATCH_SHARED_FIELDS.has(key))
          )
        : updates;

      const llmChanged = LLM_FIELDS.some(
        f => effectiveUpdates[f] !== undefined && effectiveUpdates[f] !== target[f]
      );

      if (
        llmChanged ||
        (effectiveUpdates.skillLoading !== undefined &&
          effectiveUpdates.skillLoading !== target.skillLoading) ||
        (effectiveUpdates.boardId !== undefined && effectiveUpdates.boardId !== target.boardId)
      ) {
        delete target.loadedSkills;
      }
      if (llmChanged) {
        target.conversationHistory = [];
        target.runnerSessions = {};
        target.currentThinking = '';
        delete target._compactionArmed;
        console.log(
          `🔄 [LLM Change] Reset session and history for "${target.name}" — LLM config changed`
        );
      }

      for (const key of AGENT_UPDATE_FIELDS) {
        if (effectiveUpdates[key] === undefined) continue;

        if (key === 'name' && agent.batchId) {
          target.name = `${batchBaseName} #${target.batchIndex ?? 1}`;
          continue;
        }
        if (key === 'ownerId' || key === 'boardId') {
          // Persisted by the saveAgent(target) below, which fills the owner_id
          // and board_id columns from the agent object.
          target[key] = effectiveUpdates[key];
          continue;
        }
        if (key === 'mcpAuth') {
          if (!target.mcpAuth) target.mcpAuth = {};
          const mcpAuth: Record<string, { apiKey?: string } | null> =
            effectiveUpdates.mcpAuth || {};
          for (const [serverId, conf] of Object.entries(mcpAuth)) {
            if (conf?.apiKey) {
              target.mcpAuth[serverId] = { apiKey: conf.apiKey };
            } else {
              delete target.mcpAuth[serverId];
            }
          }
          if (this.mcpManager) {
            this.mcpManager.disconnectAgent(target.id).catch(() => {});
          }
          continue;
        }
        if (key === 'credentials') {
          if (!target.credentials) target.credentials = {};
          const credentials: Record<string, string> = effectiveUpdates.credentials || {};
          for (const [name, value] of Object.entries(credentials)) {
            if (value) {
              target.credentials[name] = value;
            } else {
              delete target.credentials[name];
            }
          }
          continue;
        }
        if (key === 'project') {
          await switchProjectContext(this, target, effectiveUpdates[key]);
          continue;
        }
        target[key] = effectiveUpdates[key];
      }

      target.updatedAt = new Date().toISOString();
      await saveAgent(target);
      const sanitized = this._sanitize(target);
      this._emit('agent:updated', sanitized);
      if (target.id === id) selectedResult = sanitized;
    }

    return selectedResult || this._sanitize(agent);
  },

  /**
   * Reset instructions of all agents matching a role to their default template.
   * Returns the list of agent ids that were reset.
   */
  async resetInstructionsByRole(
    this: AgentManager,
    role: string
  ): Promise<{ error: string | null; reset: string[] }> {
    const template = AGENT_TEMPLATES.find(t => t.role === role);
    if (!template) return { error: 'no_template', reset: [] };

    const reset: string[] = [];
    for (const [id, agent] of this.agents) {
      if (agent.role !== role) continue;
      agent.instructions = template.instructions;
      agent.updatedAt = new Date().toISOString();
      await saveAgent(agent);
      this._emit('agent:updated', this._sanitize(agent));
      reset.push(id);
    }
    return { error: null, reset };
  },

  /** Drop all in-memory state for an agent. */
  _forgetAgent(this: AgentManager, id: string): void {
    this._taskQueues.delete(id);
    this._chatLocks.delete(id);
    const pendingTimer = this._updateTimers.get(id);
    if (pendingTimer) clearTimeout(pendingTimer);
    this._updateTimers.delete(id);
    this._updatePending.delete(id);
    this._conditionProcessing.delete(id);
    this.abortControllers.delete(id);
    this.agents.delete(id);
  },

  async delete(this: AgentManager, id: string): Promise<boolean> {
    const agent = this.agents.get(id);
    if (!agent) return false;
    const ownerId = this.agents.get(id)?.ownerId || null;
    if (this.executionManager) {
      this.executionManager.destroySandbox(id).catch((err: any) => {
        console.error(`Failed to destroy execution environment for agent ${id}:`, err.message);
      });
    }
    if (this.mcpManager) {
      this.mcpManager.disconnectAgent(id).catch((err: any) => {
        console.error(`Failed to disconnect MCP for agent ${id}:`, err.message);
      });
    }
    this._forgetAgent(id);
    await deleteAgentFromDb(id);
    this._emit('agent:deleted', { id, ownerId });
    return true;
  },

  async updateAllProjects(
    this: AgentManager,
    project: string | null,
    agentIdFilter: Set<string> | null = null
  ): Promise<any[]> {
    const updated: any[] = [];
    for (const agent of this.agents.values()) {
      if (agentIdFilter && !agentIdFilter.has(agent.id)) continue;
      await switchProjectContext(this, agent, project);
      agent.updatedAt = new Date().toISOString();
      await saveAgent(agent);
      updated.push(this._sanitize(agent));
      this._emit('agent:updated', this._sanitize(agent));
    }
    return updated;
  },
};
