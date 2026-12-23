/** Only a chat opened from a task gets its own history entry. */
export function dashboardRoute(hash: string, state: unknown) {
  const key = hash.replace('#', '').toLowerCase();
  // Keep old #budget links working. A board can also be the initial, hashless page.
  const view = key === 'budget' ? 'analytics' : key || 'tasks';
  if (view !== 'tasks' && view !== 'agents' && view !== 'analytics') return null;
  const taskAgentId =
    view === 'agents' &&
    state !== null &&
    typeof state === 'object' &&
    'taskAgentId' in state &&
    typeof state.taskAgentId === 'string'
      ? state.taskAgentId
      : null;
  return { view, taskAgentId };
}

export function openTaskAgent(history: Pick<History, 'pushState'>, agentId: string) {
  history.pushState({ taskAgentId: agentId }, '', '#agents');
  return { view: 'agents', taskAgentId: agentId };
}
