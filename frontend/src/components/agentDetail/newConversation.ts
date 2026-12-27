export type NewConversationOutcome = 'busy' | 'cancelled' | 'started';

/**
 * Start a conversation with a genuinely fresh context. This goes through
 * reload-context rather than a plain history wipe: the latter leaves the CLI
 * session and MCP connections alive, so the next message could still see the
 * old context. Refused while the agent works, since a reload would silently
 * abort the current request; the user has to stop it first.
 */
export async function startNewConversation({
  isBusy,
  confirm,
  reloadContext,
}: {
  isBusy: boolean;
  confirm: () => boolean;
  reloadContext: () => Promise<unknown>;
}): Promise<NewConversationOutcome> {
  if (isBusy) return 'busy';
  if (!confirm()) return 'cancelled';
  await reloadContext();
  return 'started';
}
