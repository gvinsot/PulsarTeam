export function throwIfStopped(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('Agent stopped by user');
}

/** Release the turn even when an SDK or an external tool ignores its signal.
 * The operation may finish remotely; callers must check the signal before
 * dispatching further work and suppress output from that stopped turn. */
export async function cancellable<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  throwIfStopped(signal);
  let onAbort = () => {};
  const stopped = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new Error('Agent stopped by user'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const result = await Promise.race([operation(), stopped]);
    throwIfStopped(signal);
    return result;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
