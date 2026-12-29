/**
 * Three-way merge of an agent record: what this process holds (`local`), what
 * the database holds (`remote`), and the last state both agreed on (`base`).
 * Pure: no I/O, and it never mutates its inputs. The rules, and why, are in
 * docs/adr/0002-ecritures-concurrentes-agents.md. In short:
 *
 *  - a field changed on one side only takes that side's value;
 *  - lists and maps merge entry by entry, counters add both increments;
 *  - a value changed on both sides keeps the LOCAL one (the last to be written)
 *    and is reported in `conflicts`, by field name only, never by value;
 *  - the conversation is tied to a repo and to a security profile. It is never
 *    mixed across a change of either: one side's context is taken whole.
 */

type Fields = Record<string, unknown>;

export interface AgentMerge {
  /** Top-level fields to change on the local agent; `undefined` = remove. */
  changes: Map<string, unknown>;
  /** Fields where both sides changed the same value and one had to win. */
  conflicts: string[];
}

export interface MergeInput {
  /** Last state known to match the database; null when there is none. */
  base: Fields | null;
  /** The local agent as it would be stored (JSON), used for comparisons. */
  local: Fields;
  /** The local agent itself: surviving entries keep their object identity. */
  live: Fields;
  remote: Fields;
  /** Fields a version-unaware writer overwrote: a missing list entry there is
   * a loss, not a removal, so the local entries are kept. */
  overwritten?: readonly string[];
}

/** State of the process that holds the agent; another process's is meaningless
 * here. `_`-prefixed fields (retry counters, caches) belong with these. */
const RUNTIME_FIELDS = new Set(['status', 'currentTask', 'currentThinking']);

/** Fields that only make sense together: see the header. */
const CONTEXT_FIELDS = [
  'project',
  'projectChangedAt',
  'securityProfile',
  'conversationHistory',
  'runnerSessions',
  'loadedSkills',
];

const LIST_FIELDS = new Set([
  'conversationHistory',
  'actionLogs',
  'ragDocuments',
  'skills',
  'pinnedSkills',
  'mcpServers',
  'handoffTargets',
]);

const MAP_FIELDS = new Set([
  'credentials',
  'mcpAuth',
  'projectContexts',
  'runnerSessions',
  'permissions',
  'toolHooks',
]);

const MAX_ACTION_LOGS = 200;

function isFields(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Order-independent JSON (JSONB reorders keys); null and absent are equal. */
function canonical(value: unknown): string {
  return (
    JSON.stringify(value ?? null, (_key, item: unknown) =>
      isFields(item)
        ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)))
        : item
    ) ?? 'null'
  );
}

function same(a: unknown, b: unknown): boolean {
  return a === b || canonical(a) === canonical(b);
}

type Pick = { from: 'local' | 'remote'; conflict: boolean };

function pick(base: unknown, local: unknown, remote: unknown): Pick {
  if (same(local, remote) || same(remote, base)) return { from: 'local', conflict: false };
  if (same(local, base)) return { from: 'remote', conflict: false };
  return { from: 'local', conflict: true };
}

/** Index a list by entry identity: its `id`, else its content. Repeated equal
 * entries are numbered so that two identical messages stay two messages. */
function indexList(list: unknown[]): Map<string, unknown> {
  const seen = new Map<string, number>();
  const index = new Map<string, unknown>();
  for (const item of list) {
    const key =
      isFields(item) && typeof item.id === 'string' ? `id:${item.id}` : `value:${canonical(item)}`;
    const count = seen.get(key) ?? 0;
    seen.set(key, count + 1);
    index.set(`${key}#${count}`, item);
  }
  return index;
}

function mergeList(base: unknown[], local: unknown[], live: unknown[], remote: unknown[]) {
  const baseIndex = indexList(base);
  const localIndex = indexList(local);
  const remoteIndex = indexList(remote);
  let conflict = false;

  const merged = new Map<string, unknown>();
  let position = 0;
  for (const [key, item] of localIndex) {
    const own = live[position++];
    if (remoteIndex.has(key)) {
      const theirs = remoteIndex.get(key);
      const choice = pick(baseIndex.get(key), item, theirs);
      conflict ||= choice.conflict;
      merged.set(key, choice.from === 'local' ? own : theirs);
    } else if (!baseIndex.has(key)) {
      merged.set(key, own);
    } else if (!same(baseIndex.get(key), item)) {
      // Edited here, removed there: keep the edit.
      conflict = true;
      merged.set(key, own);
    }
  }

  // Entries added remotely go before the entry they precede there. Those that
  // follow every shared entry go last, so local indices stay valid, unless the
  // remote list was rewritten from scratch: then it is the older part.
  const rewritten = base.length > 0 && ![...remoteIndex.keys()].some(key => baseIndex.has(key));
  const insertBefore = new Map<string, unknown[]>();
  let pending: unknown[] = [];
  for (const [key, item] of remoteIndex) {
    if (merged.has(key)) {
      if (pending.length > 0) insertBefore.set(key, pending);
      pending = [];
    } else if (!baseIndex.has(key)) {
      pending.push(item);
    } else if (!same(baseIndex.get(key), item)) {
      // Removed here, edited there: the local removal wins.
      conflict = true;
    }
  }
  const value = [...merged].flatMap(([key, item]) => [...(insertBefore.get(key) ?? []), item]);
  return { value: rewritten ? [...pending, ...value] : [...value, ...pending], conflict };
}

function mergeMap(base: Fields, local: Fields, live: Fields, remote: Fields) {
  const value: Fields = {};
  let conflict = false;
  for (const key of new Set([...Object.keys(local), ...Object.keys(remote)])) {
    const choice = pick(base[key], local[key], remote[key]);
    conflict ||= choice.conflict;
    const source = choice.from === 'local' ? live : remote;
    if (source[key] !== undefined) value[key] = source[key];
  }
  return { value, conflict };
}

function later(a: unknown, b: unknown): unknown {
  return typeof a === 'string' && typeof b === 'string' && b > a ? b : (a ?? b);
}

/** Counters: both processes counted their own events, so both deltas apply. */
function mergeMetrics(base: Fields, local: Fields, remote: Fields): Fields {
  const value: Fields = {};
  for (const key of new Set([...Object.keys(local), ...Object.keys(remote)])) {
    const [b, l, r] = [base[key], local[key], remote[key]];
    if (typeof l === 'number' && typeof r === 'number') {
      value[key] = typeof b === 'number' ? l + r - b : Math.max(l, r);
    } else {
      value[key] = later(l, r);
    }
  }
  return value;
}

function mergeField(key: string, input: MergeInput): { value: unknown; conflict: boolean } {
  const base = input.base?.[key];
  const local = input.local[key];
  const live = input.live[key];
  const remote = input.remote[key];
  const overwritten = input.overwritten?.includes(key) ?? false;

  if (same(local, remote)) return { value: live, conflict: false };

  if (LIST_FIELDS.has(key) && Array.isArray(local) && Array.isArray(live)) {
    if (Array.isArray(remote)) {
      const merged = mergeList(
        Array.isArray(base) && !overwritten ? base : [],
        local,
        live,
        remote
      );
      if (key !== 'actionLogs') return merged;
      const at = (log: unknown) => (isFields(log) ? String(log.timestamp ?? '') : '');
      const logs = merged.value.sort((a, b) => (at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0));
      return { value: logs.slice(-MAX_ACTION_LOGS), conflict: false };
    }
  }
  if (isFields(local) && isFields(live) && isFields(remote)) {
    if (MAP_FIELDS.has(key)) return mergeMap(isFields(base) ? base : {}, local, live, remote);
    if (key === 'metrics') {
      return { value: mergeMetrics(isFields(base) ? base : {}, local, remote), conflict: false };
    }
  }
  if (key === 'updatedAt') return { value: later(local, remote), conflict: false };

  const choice = pick(base, local, remote);
  return { value: choice.from === 'local' ? live : remote, conflict: choice.conflict };
}

const historyOf = (side: Fields | null): unknown[] =>
  Array.isArray(side?.conversationHistory) ? side.conversationHistory : [];

/** Which side's conversation context to keep whole, or null to merge normally. */
function contextWinner({ base, local, remote }: MergeInput): 'local' | 'remote' | null {
  const differs = (a: Fields, b: Fields) =>
    !same(a.project, b.project) || !same(a.securityProfile, b.securityProfile);
  if (!differs(local, remote)) return null;
  return !base || differs(local, base) ? 'local' : 'remote';
}

export function mergeAgent(input: MergeInput): AgentMerge {
  const { base, local, live, remote } = input;
  const changes = new Map<string, unknown>();
  const conflicts = new Set<string>();
  const winner = contextWinner(input);

  for (const key of new Set([...Object.keys(local), ...Object.keys(remote)])) {
    if (key === 'id' || key.startsWith('_') || RUNTIME_FIELDS.has(key)) continue;
    if (winner && CONTEXT_FIELDS.includes(key)) {
      if ((key === 'project' || key === 'securityProfile') && base) {
        if (pick(base[key], local[key], remote[key]).conflict) conflicts.add(key);
      }
      if (winner === 'remote' && !same(local[key], remote[key])) changes.set(key, remote[key]);
      continue;
    }
    const { value, conflict } = mergeField(key, input);
    if (conflict) conflicts.add(key);
    if (value !== live[key]) changes.set(key, value);
  }

  if (winner) {
    // Messages the discarded context gained since `base` must not vanish.
    const loser = winner === 'local' ? remote : local;
    const kept = winner === 'local' ? local : remote;
    const known = indexList(historyOf(base));
    const gained = [...indexList(historyOf(loser)).keys()].some(key => !known.has(key));
    if (gained) {
      const repo = loser.project;
      // Same place _switchProjectContext parks a repo's conversation. A confined
      // context is not parked: untrusted text must not reach a normal run.
      if (typeof repo === 'string' && repo && !same(repo, kept.project) && !loser.securityProfile) {
        const merged = changes.has('projectContexts')
          ? changes.get('projectContexts')
          : live.projectContexts;
        const contexts: Fields = isFields(merged) ? { ...merged } : {};
        const parked = isFields(contexts[repo]) ? contexts[repo] : {};
        const own = historyOf(parked);
        const lost = historyOf(loser);
        contexts[repo] = {
          runnerSessions: loser.runnerSessions ?? {},
          savedAt: new Date().toISOString(),
          ...parked,
          // No parked copy means nothing was kept, not that all was removed.
          conversationHistory:
            own.length > 0 ? mergeList(historyOf(base), own, own, lost).value : lost,
        };
        changes.set('projectContexts', contexts);
      } else {
        conflicts.add('conversationHistory');
      }
    }
  }
  return { changes, conflicts: [...conflicts] };
}
