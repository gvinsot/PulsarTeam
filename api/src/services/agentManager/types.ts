// ─── Shared types of the AgentManager mixins ────────────────────────────────
//
// `Agent` (database/agents.ts) describes a STORED agent, whose fields are all
// optional because old rows predate some of them. `LiveAgent` is what
// `agentManager.agents` holds: `toLiveAgent` (load) and `create` guarantee the
// collections and metrics below, so the mixins read them without a guard.
import type { Agent } from '../database/agents.js';
import type { AgentSecurityProfile } from '../security/externalRunProfile.js';
import type { ToolHooksConfig } from '../toolHooks.js';
import type { TaskPlan } from './taskPlan.js';

/** One stored message of an agent's conversation. */
export interface HistoryEntry {
  role: string;
  content: string;
  timestamp?: string;
  /** 'compaction-summary', 'delegation-task', 'workflow-action'… */
  type?: string;
  [key: string]: unknown;
}

export interface AgentMetrics {
  totalMessages: number;
  totalTokensIn: number;
  totalTokensOut: number;
  lastActiveAt: string | null;
  errors: number;
}

export interface ActionLogEntry {
  id: string;
  type: string;
  message: string;
  error: string | null;
  taskId: string | null;
  taskTitle: string | null;
  timestamp: string;
  durationMs?: number;
}

export interface RagDocument {
  id: string;
  name: string;
  content: string;
  type?: string;
  url?: string;
  addedAt?: string;
  lastFetched?: string;
}

/** Conversation state parked while the agent works on another repository. */
export interface ProjectContext {
  conversationHistory: HistoryEntry[];
  _compactionArmed?: boolean;
  runnerSessions?: Record<string, string>;
  savedAt?: string;
}

/** How an execution wait ended — see _pollTaskVerdict for the priority order. */
export type TaskVerdict = 'completed' | 'stopped' | 'moved' | 'deleted';

/** An agent loaded in this process — see the header. */
export interface LiveAgent extends Agent {
  conversationHistory: HistoryEntry[];
  metrics: AgentMetrics;
  actionLogs: ActionLogEntry[];
  ragDocuments: RagDocument[];
  skills: string[];
  mcpServers: string[];
  mcpAuth: Record<string, { apiKey?: string }>;
  credentials: Record<string, string>;
  projectContexts: Record<string, ProjectContext>;
  runnerSessions: Record<string, string>;
  description?: string;
  instructions?: string;
  currentTask?: string | null;
  currentThinking?: string;
  isLeader?: boolean;
  isVoice?: boolean;
  batchId?: string | null;
  batchIndex?: number | null;
  projectChangedAt?: string | null;
  createdAt?: string;
  updatedAt?: string;
  taskPlan?: TaskPlan | null;
  toolHooks?: ToolHooksConfig | null;
  /** MCP servers attached by hand, as opposed to brought in by a plugin. */
  mcpServersExplicit?: string[];
  pluginMcpServers?: string[];
  securityProfile?: AgentSecurityProfile | null;
  /** True while the next compaction may still fire (hysteresis). */
  _compactionArmed?: boolean;
  /** Set during the one retry that follows a reactive compaction. */
  _compactionRetried?: boolean;
  /** Transient stream errors retried so far in the current turn. */
  _streamRetryCount?: number;
  // Short-lived tool result caches (tools.ts, tools/handlers.ts).
  _lastListDirCache?: Record<string, { at: number; result: unknown }>;
  _lastListMyTasks?: number;
  _lastListMyTasksHash?: string;
  _lastCheckStatus?: number;
}

/**
 * Complete a stored agent in place (same object, same identity) with the
 * collections every live agent has. Existing values are never replaced.
 */
export function toLiveAgent(agent: Agent): LiveAgent {
  const stored = agent as Partial<LiveAgent>;
  return Object.assign(agent, {
    conversationHistory: stored.conversationHistory || [],
    metrics: stored.metrics || {
      totalMessages: 0,
      totalTokensIn: 0,
      totalTokensOut: 0,
      lastActiveAt: null,
      errors: 0,
    },
    actionLogs: stored.actionLogs || [],
    ragDocuments: stored.ragDocuments || [],
    skills: stored.skills || [],
    mcpServers: stored.mcpServers || [],
    mcpAuth: stored.mcpAuth || {},
    credentials: stored.credentials || {},
    projectContexts: stored.projectContexts || {},
    runnerSessions: stored.runnerSessions || {},
  });
}
