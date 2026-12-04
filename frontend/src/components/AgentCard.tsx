import {
  MessageSquare,
  Cpu,
  Zap,
  FolderOpen,
  Crown,
  StopCircle,
  ShieldAlert,
  ListChecks,
} from 'lucide-react';
import type { ReactNode } from 'react';
import type { Agent, AgentRunner, AgentStatusValue } from '../types';
import { summarizeAgentPlan } from './agentPlan';

const STATUS_STYLES: Record<AgentStatusValue, { dot: string; label: string; textColor: string }> = {
  idle: { dot: 'bg-emerald-500', label: 'Idle', textColor: 'text-emerald-400' },
  busy: { dot: 'bg-amber-500 animate-pulse', label: 'Working...', textColor: 'text-amber-400' },
  error: { dot: 'bg-red-500', label: 'Error', textColor: 'text-red-400' },
};

// Friendly names for the execution runners. Used when an agent has no explicit
// LLM config and therefore runs on the runner's built-in default model — in
// that case provider/model are empty/stale, so we show the runner name instead.
// Partial: 'aider' and the deprecated 'coder' alias have no entry here.
const RUNNER_LABELS: Partial<Record<AgentRunner, string>> = {
  sandbox: 'Pulsar Agent',
  claudecode: 'Claude Code',
  openclaw: 'OpenClaw',
  hermes: 'Hermes',
  opencode: 'OpenCode',
  codex: 'OpenAI Codex',
  vibe: 'Mistral Vibe',
  gemini: 'Gemini CLI',
};

interface AgentCardProps {
  agent: Agent;
  /** The live streamed "thinking" text, when the agent is mid-turn. */
  thinking?: string;
  isSelected?: boolean;
  /** 'grid' (default card) or 'list'. */
  viewMode?: string;
  onClick?: () => void;
  onStop?: (agentId: string) => void;
  emphasizedBorder?: boolean;
  /** Reserved slot under the metrics row — the batch member switcher uses it. */
  footer?: ReactNode;
}

export default function AgentCard({
  agent,
  thinking,
  isSelected,
  viewMode,
  onClick,
  onStop,
  emphasizedBorder = false,
  footer = null,
}: AgentCardProps) {
  const effectiveStatus = thinking ? 'busy' : agent.status;
  const status = STATUS_STYLES[effectiveStatus] || STATUS_STYLES.idle;
  const truncatedThinking = thinking
    ? thinking.slice(-120) + (thinking.length > 120 ? '' : '')
    : null;
  const disabled = agent.enabled === false;
  const plan = summarizeAgentPlan(agent.taskPlan);
  // No explicit LLM config → the agent uses the runner's built-in default model.
  const runnerLabel = agent.runner ? RUNNER_LABELS[agent.runner] : undefined;
  const usesRunnerDefaultLlm = !agent.llmConfigId && !!runnerLabel;

  if (viewMode === 'list') {
    return (
      <div
        onClick={onClick}
        className={`px-4 py-3 rounded-xl cursor-pointer transition-all duration-200 ${emphasizedBorder ? 'border-2' : 'border'} ${
          disabled ? 'opacity-50' : ''
        } ${
          isSelected
            ? 'bg-indigo-500/10 border-indigo-500/40'
            : 'bg-dark-800/50 border-dark-700/50 hover:bg-dark-800 hover:border-dark-600'
        }`}
      >
        <div className="flex items-center gap-4">
          <div className="text-2xl flex-shrink-0">{agent.icon}</div>
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2">
              <span className="font-semibold text-sm text-dark-100 truncate">{agent.name}</span>
              {agent.isLeader && (
                <span title="Leader" className="inline-flex flex-shrink-0">
                  <Crown className="w-3.5 h-3.5 text-amber-400" />
                </span>
              )}
              <div className={`w-2 h-2 rounded-full flex-shrink-0 ${status.dot}`} />
            </div>
            <p className="text-xs text-dark-400 truncate">
              {agent.role} ·{' '}
              {usesRunnerDefaultLlm
                ? `${runnerLabel} · default model`
                : `${agent.provider}/${agent.model}`}
            </p>
            {agent.project && (
              <p className="text-xs text-indigo-400 truncate flex items-center gap-1">
                <FolderOpen className="w-3 h-3" />
                {agent.project}
              </p>
            )}
          </div>
          {thinking && (
            <div className="hidden sm:block text-xs text-dark-400 truncate max-w-[200px] font-mono">
              {truncatedThinking}
            </div>
          )}
          <div className="flex items-center gap-3 flex-shrink-0 text-xs text-dark-400">
            <span className="flex items-center gap-1">
              <MessageSquare className="w-3 h-3" />
              {agent.metrics?.totalMessages || 0}
            </span>
            {disabled ? (
              <span className="text-dark-500">Disabled</span>
            ) : effectiveStatus === 'busy' && onStop ? (
              <button
                onClick={e => {
                  e.stopPropagation();
                  onStop(agent.id);
                }}
                className="flex items-center gap-1 px-2 py-1 bg-red-500/20 hover:bg-red-500/30 text-red-400 rounded-lg transition-colors"
                title="Stop agent"
              >
                <StopCircle className="w-3.5 h-3.5" />
                <span>Stop</span>
              </button>
            ) : (
              <span className={status.textColor}>{status.label}</span>
            )}
          </div>
        </div>
        {footer && <div className="mt-2">{footer}</div>}
      </div>
    );
  }

  return (
    <div
      onClick={onClick}
      className={`rounded-xl cursor-pointer transition-all duration-200 ${emphasizedBorder ? 'border-2' : 'border'} overflow-hidden group ${
        disabled ? 'opacity-50' : ''
      } ${
        isSelected
          ? 'bg-indigo-500/10 border-indigo-500/40 shadow-lg shadow-indigo-500/10'
          : 'bg-dark-800/50 border-dark-700/50 hover:bg-dark-800 hover:border-dark-600 hover:shadow-lg hover:shadow-black/20'
      }`}
    >
      {/* Color accent bar */}
      <div className="h-1" style={{ backgroundColor: agent.color }} />

      <div className="p-4">
        <div className="flex items-start justify-between mb-3">
          <div className="flex items-center gap-3">
            <div className="text-2xl p-2 rounded-lg bg-dark-700/50">{agent.icon}</div>
            <div>
              <h3 className="font-semibold text-dark-100 text-sm">{agent.name}</h3>
              <p className="text-xs text-dark-400 capitalize">{agent.role}</p>
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            {agent.isLeader && (
              <span title="Leader" className="inline-flex">
                <Crown className="w-3.5 h-3.5 text-amber-400" />
              </span>
            )}
            {agent.securityProfile?.mode === 'external' && (
              <span
                title="Restricted profile: working on an external task — fresh context, no credentials, no MCP servers. Lifted at its next regular task or on a context reload."
                className="inline-flex"
              >
                <ShieldAlert className="w-3.5 h-3.5 text-sky-400" />
              </span>
            )}
            {disabled ? (
              <span className="text-xs font-medium text-dark-500">Disabled</span>
            ) : effectiveStatus === 'busy' && onStop ? (
              <button
                onClick={e => {
                  e.stopPropagation();
                  onStop(agent.id);
                }}
                className="flex items-center gap-1 px-2 py-0.5 bg-red-500/20 hover:bg-red-500/30 text-red-400 rounded-lg transition-colors text-xs"
                title="Stop agent"
              >
                <StopCircle className="w-3 h-3" />
                Stop
              </button>
            ) : (
              <>
                <div className={`w-2 h-2 rounded-full ${status.dot}`} />
                <span className={`text-xs font-medium ${status.textColor}`}>{status.label}</span>
              </>
            )}
          </div>
        </div>

        {/* Provider info */}
        <div className="flex items-center gap-2 mb-3 text-xs">
          {usesRunnerDefaultLlm ? (
            <>
              <span
                className="px-2 py-0.5 rounded-full bg-purple-500/10 text-purple-400 border border-purple-500/20 truncate"
                title="Using the runner's built-in default model"
              >
                {runnerLabel}
              </span>
              <span className="text-dark-400 truncate text-[11px]">default model</span>
            </>
          ) : (
            <>
              <span
                className={`px-2 py-0.5 rounded-full ${
                  agent.provider === 'claude'
                    ? 'bg-orange-500/10 text-orange-400 border border-orange-500/20'
                    : 'bg-blue-500/10 text-blue-400 border border-blue-500/20'
                }`}
              >
                {agent.provider}
              </span>
              <span className="text-dark-400 truncate font-mono text-[11px]">{agent.model}</span>
            </>
          )}
          {agent.project && (
            <span className="flex items-center gap-1 px-2 py-0.5 rounded-full bg-indigo-500/10 text-indigo-400 border border-indigo-500/20 truncate">
              <FolderOpen className="w-3 h-3 flex-shrink-0" />
              <span className="truncate">{agent.project}</span>
            </span>
          )}
        </div>

        {/* Thinking/streaming indicator */}
        {thinking && (
          <div className="mb-3 p-2 rounded-lg bg-dark-900/80 border border-dark-600/50 animate-fadeIn">
            <div className="flex items-center gap-2 mb-1">
              <div className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse" />
              <span className="text-[11px] text-amber-400 font-medium">Thinking...</span>
            </div>
            <p className="text-[11px] text-dark-300 font-mono leading-relaxed line-clamp-2">
              {truncatedThinking}
            </p>
          </div>
        )}

        {/* Plan (todo_write) */}
        {plan && (
          <div
            className="mb-3 flex items-center gap-1.5 text-[11px] text-dark-300"
            title={plan.checklist}
          >
            <ListChecks className="w-3 h-3 flex-shrink-0 text-indigo-400" />
            <span className="text-indigo-400 font-medium flex-shrink-0">
              Plan {plan.done}/{plan.total}
            </span>
            {plan.current && <span className="truncate">· {plan.current}</span>}
          </div>
        )}

        {/* Description */}
        {agent.description && (
          <p className="text-xs text-dark-400 line-clamp-2 mb-3">{agent.description}</p>
        )}

        {/* Metrics bar */}
        <div className="flex items-center justify-between text-[11px] text-dark-400 pt-2 border-t border-dark-700/50">
          <span className="flex items-center gap-1">
            <MessageSquare className="w-3 h-3" />
            {agent.metrics?.totalMessages || 0} msgs
          </span>
          <span className="flex items-center gap-1">
            <Zap className="w-3 h-3" />
            {formatTokens(agent.metrics?.totalTokensIn || 0, agent.metrics?.totalTokensOut || 0)}
          </span>
          <span className="flex items-center gap-1">
            <Cpu className="w-3 h-3" />
            {agent.tasks?.active ?? 0} tasks
          </span>
        </div>

        {/* Optional footer slot (e.g. batch member switcher) — reserved space
            below the metrics so overlays never cover the card content. */}
        {footer && <div className="mt-3 flex justify-end">{footer}</div>}
      </div>
    </div>
  );
}

function formatTokens(inp: number, out: number) {
  const total = inp + out;
  if (total >= 1000000) return (total / 1000000).toFixed(1) + 'M';
  if (total >= 1000) return (total / 1000).toFixed(1) + 'K';
  return total + ' tok';
}
