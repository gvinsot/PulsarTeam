export interface TerminalAuthNotice {
  message: string | null;
  dismissed: boolean;
}

export const initialTerminalAuthNotice: TerminalAuthNotice = { message: null, dismissed: false };

/** Terminal resets, redraws and reconnects must not erase a login diagnostic. */
export function terminalAuthNoticeReducer(
  state: TerminalAuthNotice,
  frame: { type?: string; message?: unknown }
): TerminalAuthNotice {
  if (frame.type === 'dismiss_auth_error') return { ...state, dismissed: true };
  if (frame.type !== 'auth_error') return state;
  if (frame.message === null) return initialTerminalAuthNotice;
  if (typeof frame.message !== 'string' || !frame.message.trim()) return state;
  // A reconnect replays the same diagnostic; respect this viewer's dismissal.
  if (frame.message === state.message) return state;
  return { message: frame.message, dismissed: false };
}
