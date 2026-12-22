import { checkBoardAccess } from '../middleware/authz.js';
import type { SessionClaims } from '../middleware/session.js';
import type { Task } from '../services/database/tasks.js';
import { checkAgentAccess, type AgentAccessSubject } from './agentAccess.js';

export type TaskScope = Pick<Task, 'boardId' | 'agentId'>;

/**
 * Shared by HTTP mutations and socket execution. A board always takes
 * precedence over the owning agent. For legacy board-less tasks, only the
 * persisted owner counts, never the executor supplied by the caller.
 */
export async function canEditTask(
  agents: ReadonlyMap<string, AgentAccessSubject>,
  task: TaskScope,
  user: SessionClaims
): Promise<boolean> {
  if (!user?.userId) return false;
  if (task.boardId) {
    return (await checkBoardAccess(task.boardId, user.userId, user.role, 'edit')).ok;
  }
  if (user.role === 'admin') return true;
  const owner = task.agentId ? agents.get(task.agentId) : undefined;
  return (await checkAgentAccess(owner, user, 'edit')).ok;
}
