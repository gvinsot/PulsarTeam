// Coalesces agent:stream:chunk frames into one state update per flush window.
//
// Each chunk used to call setStreamBuffers directly, so every token of every
// streaming agent re-rendered App → Dashboard → the whole task board. With a
// few agents running that kept the tab at >10% CPU while the board only showed
// three spinners. Chunks are now buffered per agent and applied together at
// most once per `delayMs` (≈10 updates/s, still smooth for streamed text).

export interface ChunkBatcher {
  /** Queue `chunk` for `agentId`; schedules a flush if none is pending. */
  push(agentId: string, chunk: string): void;
  /** Drop the queued chunks of one agent (stream restarted), or of all agents
   *  (a server snapshot replaces every buffer). */
  discard(agentId?: string): void;
  /** Apply the queued chunks now. */
  flush(): void;
  /** Cancel the pending flush and forget queued chunks (socket teardown). */
  dispose(): void;
}

export interface ChunkBatcherDeps {
  /** Receives agentId → concatenated chunks, in arrival order per agent. */
  apply: (batch: Map<string, string>) => void;
  schedule?: (fn: () => void, delayMs: number) => unknown;
  cancel?: (handle: unknown) => void;
  delayMs?: number;
}

export const STREAM_FLUSH_MS = 100;

export function createChunkBatcher({
  apply,
  schedule = (fn, ms) => setTimeout(fn, ms),
  cancel = handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
  delayMs = STREAM_FLUSH_MS,
}: ChunkBatcherDeps): ChunkBatcher {
  let pending = new Map<string, string>();
  let handle: unknown = null;

  const flush = () => {
    if (handle !== null) cancel(handle);
    handle = null;
    if (pending.size === 0) return;
    const batch = pending;
    pending = new Map();
    apply(batch);
  };

  return {
    push(agentId, chunk) {
      if (!chunk) return;
      pending.set(agentId, (pending.get(agentId) || '') + chunk);
      if (handle === null) handle = schedule(flush, delayMs);
    },
    discard(agentId) {
      if (agentId === undefined) pending.clear();
      else pending.delete(agentId);
    },
    flush,
    dispose() {
      if (handle !== null) cancel(handle);
      handle = null;
      pending.clear();
    },
  };
}

/** Append a flushed batch to the buffers; same reference when nothing changes. */
export function appendChunks(
  prev: Record<string, string>,
  batch: Map<string, string>
): Record<string, string> {
  if (batch.size === 0) return prev;
  const next = { ...prev };
  for (const [agentId, text] of batch) next[agentId] = (prev[agentId] || '') + text;
  return next;
}
