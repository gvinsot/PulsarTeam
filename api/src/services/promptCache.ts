// ─── Prompt caching ──────────────────────────────────────────────────────────
//
// Anthropic only caches a prompt prefix when the request marks it with
// `cache_control` breakpoints. Without one, every turn of an agent loop paid
// full price for the whole system prompt again. OpenAI caches stable prefixes
// on its own, so both vendors gain when the prompt starts with its stable part.
//
// How the pieces fit:
//   1. _buildSystemPrompt (agentManager/chat.ts) puts the stable sections first
//      (identity, instructions, plugins, credentials, MCP tools, rules), then
//      PROMPT_CACHE_BOUNDARY, then the variable sections (date, swarm roster,
//      RAG docs, relevant tasks, file tree).
//   2. sendMessage calls splitPromptCacheBoundary right away. The sentinel never
//      leaves it: the system message carries the plain text plus
//      `cachePrefixLength`, which other providers ignore. Code that appends to
//      the prompt (task plan) keeps the prefix valid.
//   3. ClaudeProvider builds `system` with anthropicSystemBlocks (breakpoint 1,
//      on the stable block) and marks the end of the conversation with
//      withHistoryBreakpoint (breakpoint 2). The next turn reads both from cache.
//   4. Usage keeps `inputTokens` as the full prompt size (uncached + cache
//      write + cache read, the same convention as OpenAI's prompt_tokens and
//      the runner's Claude transcript parser). The cache counts go along in
//      `cacheReadTokens` / `cacheCreationTokens`, and priceTokens bills them.
//
// Rejected: putting a breakpoint on the whole system prompt when no boundary is
// known. The prompt then changes every turn, and each request pays the 25 %
// cache-write premium without ever getting a read.

/** Marks the end of the cacheable system-prompt prefix. Stripped by sendMessage. */
export const PROMPT_CACHE_BOUNDARY = '\u0000<<prompt-cache-boundary>>\u0000';

const EPHEMERAL = { type: 'ephemeral' } as const;

export interface SplitPrompt {
  content: string;
  /** Length (chars) of the stable prefix of `content`, when one was marked. */
  cachePrefixLength?: number;
}

/** Remove the boundary sentinel and report where it was. */
export function splitPromptCacheBoundary(prompt: string): SplitPrompt {
  const at = prompt.indexOf(PROMPT_CACHE_BOUNDARY);
  if (at < 0) return { content: prompt };
  const content = prompt.slice(0, at) + prompt.slice(at + PROMPT_CACHE_BOUNDARY.length);
  // A second sentinel would be a bug upstream; never let one reach a model.
  const clean = content.split(PROMPT_CACHE_BOUNDARY).join('');
  return at > 0 ? { content: clean, cachePrefixLength: at } : { content: clean };
}

export interface AnthropicTextBlock {
  type: 'text';
  text: string;
  cache_control?: typeof EPHEMERAL;
}

/**
 * Anthropic `system` parameter: the stable prefix as its own block with a
 * cache breakpoint, the variable rest in a second block. Without a usable
 * prefix the plain string is returned (no breakpoint, see header).
 */
export function anthropicSystemBlocks(
  content: string,
  cachePrefixLength?: number
): string | AnthropicTextBlock[] {
  if (
    typeof cachePrefixLength !== 'number' ||
    !Number.isInteger(cachePrefixLength) ||
    cachePrefixLength <= 0 ||
    cachePrefixLength > content.length
  ) {
    return content;
  }
  const stable = content.slice(0, cachePrefixLength);
  const rest = content.slice(cachePrefixLength);
  const blocks: AnthropicTextBlock[] = [{ type: 'text', text: stable, cache_control: EPHEMERAL }];
  if (rest) blocks.push({ type: 'text', text: rest });
  return blocks;
}

// Block types the Messages API accepts a cache_control on. Thinking blocks are
// cached with their turn but cannot carry a breakpoint themselves.
const CACHEABLE_BLOCKS = new Set(['text', 'image', 'document', 'tool_use', 'tool_result']);

type AnthropicMessage = { role: string; content: unknown };

/**
 * Put a breakpoint on the last block of the last message, so the whole
 * conversation so far is cached for the next request (the agent loop resends it
 * with one more tool result). Returns new objects and leaves the input alone.
 */
export function withHistoryBreakpoint<T extends AnthropicMessage>(messages: T[]): T[] {
  if (messages.length === 0) return messages;
  const last = messages[messages.length - 1];
  let blocks: unknown[];
  if (typeof last.content === 'string') {
    if (!last.content) return messages;
    blocks = [{ type: 'text', text: last.content }];
  } else if (Array.isArray(last.content) && last.content.length > 0) {
    blocks = [...last.content];
  } else {
    return messages;
  }
  const tail = blocks[blocks.length - 1];
  if (!tail || typeof tail !== 'object') return messages;
  const type = (tail as { type?: unknown }).type;
  if (typeof type !== 'string' || !CACHEABLE_BLOCKS.has(type)) return messages;
  blocks[blocks.length - 1] = { ...tail, cache_control: EPHEMERAL };
  return [...messages.slice(0, -1), { ...last, content: blocks }];
}

/** Provider-neutral usage, as yielded in `done` events and returned by chat(). */
export interface CachedUsage {
  /** Full prompt size: uncached + cache write + cache read. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

const count = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/** Map an Anthropic `usage` object (input_tokens excludes cached tokens there). */
export function anthropicUsage(usage: unknown): CachedUsage {
  const u = (usage && typeof usage === 'object' ? usage : {}) as Record<string, unknown>;
  const cacheReadTokens = count(u.cache_read_input_tokens);
  const cacheCreationTokens = count(u.cache_creation_input_tokens);
  return {
    inputTokens: count(u.input_tokens) + cacheReadTokens + cacheCreationTokens,
    outputTokens: count(u.output_tokens),
    cacheReadTokens,
    cacheCreationTokens,
  };
}

/**
 * Cached prompt tokens reported by an OpenAI-compatible usage object: chat
 * completions use `prompt_tokens_details`, the Responses API
 * `input_tokens_details`. Already included in prompt/input tokens.
 */
export function openAICachedTokens(usage: unknown): number {
  const u = (usage && typeof usage === 'object' ? usage : {}) as Record<string, unknown>;
  for (const key of ['prompt_tokens_details', 'input_tokens_details']) {
    const details = u[key];
    if (details && typeof details === 'object') {
      return count((details as Record<string, unknown>).cached_tokens);
    }
  }
  return 0;
}

// ─── Pricing ────────────────────────────────────────────────────────────────

export interface CacheTokens {
  read?: number;
  write?: number;
}

export interface CacheRates {
  /** Multiplier on the input price for a cache read. */
  read: number;
  /** Multiplier on the input price for a cache write. */
  write: number;
}

const FULL_PRICE: CacheRates = { read: 1, write: 1 };

/**
 * Cache multipliers by vendor. Anthropic: 5-minute writes cost 1.25×, reads
 * 0.1×. OpenAI: no write premium; the read discount depends on the model
 * family. Unknown vendors are billed at full price, which never under-reports.
 */
export function cacheRatesFor(provider: unknown, model: unknown): CacheRates {
  const p = String(provider ?? '').toLowerCase();
  const m = String(model ?? '')
    .toLowerCase()
    .replace(/^.*\//, '');
  if (/anthropic|claude/.test(p) || m.startsWith('claude')) return { read: 0.1, write: 1.25 };
  if (/openai/.test(p) || /^(gpt|o\d|codex)/.test(m)) {
    if (m.startsWith('gpt-5') || m.startsWith('codex')) return { read: 0.1, write: 1 };
    if (m.startsWith('gpt-4.1') || /^o\d/.test(m)) return { read: 0.25, write: 1 };
    return { read: 0.5, write: 1 };
  }
  return FULL_PRICE;
}

/**
 * Cost in USD of one request. Prices are per million tokens. `inputTokens` is
 * the full prompt size; the cached part of it is billed at the cache rates.
 */
export function priceTokens(
  inputTokens: number,
  outputTokens: number,
  perInput: number,
  perOutput: number,
  cache: CacheTokens = {},
  rates: CacheRates = FULL_PRICE
): number {
  const read = count(cache.read);
  const write = count(cache.write);
  const uncached = Math.max(0, count(inputTokens) - read - write);
  return (
    ((uncached + write * rates.write + read * rates.read) * perInput +
      count(outputTokens) * perOutput) /
    1e6
  );
}
