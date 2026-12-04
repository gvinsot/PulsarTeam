// ─── Parallel read-only tool calls within one turn ───────────────────────────
//
// ADR docs/adr-sandbox-agentic-loop-2026-11-06.md, Lot 3 §8 (P8). Every native
// tool call is an HTTP round trip to the runner, so a turn that reads six files
// used to pay six latencies in a row. _processToolCalls now splits the turn into
// batches: a run of consecutive READ-ONLY calls executes concurrently (capped),
// and every other call (writes, run_command, background control, handlers such
// as update_task / mcp_call / ask_agent) is a barrier that runs alone, in order.
// Results are reassembled in call order, so the model sees exactly what the
// sequential loop produced.
//
// Read-only here means "no side effect a later call in the same run of reads
// could observe": these tools only read the project tree through the runner.

/** Tools that only read the project tree and may run side by side. */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'read_file',
  'list_dir',
  'search_files',
  'glob',
]);

/** Max read-only calls in flight at once for one agent. */
export const READ_CONCURRENCY = 6;

export interface ToolBatch<T> {
  /** true = the calls may run concurrently (≥ 2 consecutive read-only calls). */
  parallel: boolean;
  calls: T[];
}

/** Split a turn's calls into ordered batches; a call that failed to parse
 *  (`error`) is never parallelised, its result is produced inline anyway. */
export function planToolBatches<T extends { tool: string; error?: string }>(
  calls: T[]
): ToolBatch<T>[] {
  const batches: ToolBatch<T>[] = [];
  let run: T[] = [];
  const flush = () => {
    if (run.length === 1) batches.push({ parallel: false, calls: run });
    else if (run.length > 1) batches.push({ parallel: true, calls: run });
    run = [];
  };
  for (const call of calls) {
    if (READ_ONLY_TOOLS.has(call.tool) && !call.error) {
      run.push(call);
      continue;
    }
    flush();
    batches.push({ parallel: false, calls: [call] });
  }
  flush();
  return batches;
}

/** Promise.all with at most `limit` tasks in flight; output keeps input order. */
export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return out;
}
