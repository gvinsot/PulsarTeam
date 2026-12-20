// ─── System prompt size accounting ───────────────────────────────────────────
//
// The agent system prompt (chat: _buildSystemPrompt, CLI runners:
// buildRunnerInstructions) is a concatenation of sections: identity, reference
// docs, active plugins, MCP tool signatures, tasks, project context… Before
// optimizing it we need a baseline of what each section costs, so both builders
// assemble the prompt through a PromptBuilder that records the size of every
// named section and, for the two sections that grow with configuration, of each
// item inside it (one per plugin, one per MCP server).
//
// Tokens are an estimate (chars / 4, the same ratio as the 📋 [System Prompt]
// log line), good enough to rank sections; it is not a tokenizer.
//
// The last breakdown of each agent is kept in memory (bounded) so the Prompt
// Inspector MCP (services/promptInspectorMcp.ts) and logs can read it without
// rebuilding the prompt.

/** Rough chars → tokens ratio used everywhere in this module. */
export const CHARS_PER_TOKEN = 4;

/** Estimated token count of `chars` characters. */
export function estimateTokens(chars: number): number {
  return Math.ceil(Math.max(0, chars) / CHARS_PER_TOKEN);
}

/** One plugin / MCP server inside a section. */
export interface PromptSectionItem {
  name: string;
  chars: number;
  tokens: number;
  /** Optional extra detail, e.g. the number of tools of an MCP server. */
  detail?: string;
}

export interface PromptSection {
  /** Stable machine id, e.g. 'plugins', 'mcp_tools'. */
  id: string;
  /** Human label, usually the prompt header. */
  label: string;
  chars: number;
  tokens: number;
  items?: PromptSectionItem[];
  /**
   * True when the section lies before the prompt-cache boundary (cacheable,
   * stable across turns), false after it. Absent when the prompt has no boundary.
   */
  cached?: boolean;
}

export type PromptSurface = 'chat' | 'runner';

export interface PromptBreakdown {
  agentId: string;
  agentName: string;
  surface: PromptSurface;
  totalChars: number;
  totalTokens: number;
  /** Chars before the prompt-cache boundary (promptCache.ts), when there is one. */
  stableChars?: number;
  /** In prompt order. A section id appears once (repeated adds are merged). */
  sections: PromptSection[];
  builtAt: string;
}

/** Build an item list entry from a name and the exact text it contributed. */
export function promptItem(name: string, text: string, detail?: string): PromptSectionItem {
  const item: PromptSectionItem = {
    name,
    chars: text.length,
    tokens: estimateTokens(text.length),
  };
  if (detail) item.detail = detail;
  return item;
}

/**
 * Accumulates prompt text section by section. `text()` is exactly the
 * concatenation of every `add` (and of the cache marker), so switching a
 * builder from `s += x` to `prompt.add(id, label, x)` cannot change the prompt.
 */
export class PromptBuilder {
  private readonly parts: string[] = [];
  private readonly sections = new Map<string, PromptSection>();
  private measuredChars = 0;
  private stableChars: number | null = null;

  /**
   * Append the prompt-cache marker (promptCache.ts). It is part of `text()`
   * (the caller strips it before sending) but not of any section or total;
   * sections added before it are flagged `cached`.
   */
  markCacheBoundary(marker: string): this {
    this.parts.push(marker);
    this.stableChars = this.measuredChars;
    return this;
  }

  /** Append `text` under section `id`. Empty text is ignored. */
  add(id: string, label: string, text: string, items?: PromptSectionItem[]): this {
    if (!text) return this;
    this.parts.push(text);
    this.measuredChars += text.length;
    const existing = this.sections.get(id);
    if (existing) {
      existing.chars += text.length;
      existing.tokens = estimateTokens(existing.chars);
      if (items?.length) existing.items = [...(existing.items || []), ...items];
    } else {
      const section: PromptSection = {
        id,
        label,
        chars: text.length,
        tokens: estimateTokens(text.length),
      };
      if (items?.length) section.items = [...items];
      // Before the boundary is marked, `cached` is settled in breakdown().
      if (this.stableChars !== null) section.cached = false;
      this.sections.set(id, section);
    }
    return this;
  }

  text(): string {
    return this.parts.join('');
  }

  breakdown(agentId: string, agentName: string, surface: PromptSurface): PromptBreakdown {
    const totalChars = this.measuredChars;
    const hasBoundary = this.stableChars !== null;
    return {
      agentId,
      agentName,
      surface,
      totalChars,
      totalTokens: estimateTokens(totalChars),
      ...(this.stableChars !== null ? { stableChars: this.stableChars } : {}),
      sections: [...this.sections.values()].map(section => ({
        ...section,
        ...(section.items ? { items: [...section.items] } : {}),
        ...(hasBoundary ? { cached: section.cached !== false } : {}),
      })),
      builtAt: new Date().toISOString(),
    };
  }
}

/**
 * Same breakdown with one more section appended (the per-turn task plan is
 * added to the chat prompt after it was built, see chat.ts applyTaskPlan).
 */
export function withExtraSection(
  breakdown: PromptBreakdown,
  id: string,
  label: string,
  text: string
): PromptBreakdown {
  if (!text) return breakdown;
  const replaced = breakdown.sections.find(section => section.id === id)?.chars ?? 0;
  const totalChars = breakdown.totalChars - replaced + text.length;
  return {
    ...breakdown,
    totalChars,
    totalTokens: estimateTokens(totalChars),
    sections: [
      ...breakdown.sections.filter(section => section.id !== id),
      {
        id,
        label,
        chars: text.length,
        tokens: estimateTokens(text.length),
        // Appended after the prompt, so after the cache boundary when there is one.
        ...(breakdown.stableChars !== undefined ? { cached: false } : {}),
      },
    ],
  };
}

// ── Last breakdown per agent ─────────────────────────────────────────────────

/** Bound on remembered agents; the oldest entry is evicted beyond it. */
const MAX_REMEMBERED = 500;
const lastBreakdowns = new Map<string, PromptBreakdown>();

export function recordPromptBreakdown(breakdown: PromptBreakdown): void {
  // Re-insert so Map order is "least recently recorded first".
  lastBreakdowns.delete(breakdown.agentId);
  lastBreakdowns.set(breakdown.agentId, breakdown);
  while (lastBreakdowns.size > MAX_REMEMBERED) {
    const oldest = lastBreakdowns.keys().next().value;
    if (oldest === undefined) break;
    lastBreakdowns.delete(oldest);
  }
}

export function getLastPromptBreakdown(agentId: string): PromptBreakdown | null {
  return lastBreakdowns.get(agentId) ?? null;
}

/** Test hook. */
export function clearPromptBreakdowns(): void {
  lastBreakdowns.clear();
}

// ── Rendering ────────────────────────────────────────────────────────────────

function percent(part: number, total: number): string {
  if (total <= 0) return '0%';
  return `${((part / total) * 100).toFixed(1)}%`;
}

/** Compact one-line summary for logs: `plugins=1.2k mcp_tools=3.4k …` (tokens). */
export function summarizeBreakdownForLog(breakdown: PromptBreakdown): string {
  return breakdown.sections.map(section => `${section.id}=${section.tokens}`).join(' ');
}

/**
 * Human-readable report: sections sorted by size, then the items of each
 * section (plugins, MCP servers) sorted by size, each with chars, ~tokens and
 * its share of the total.
 */
export function formatPromptBreakdown(breakdown: PromptBreakdown, maxItems = 20): string {
  const total = breakdown.totalChars;
  const lines: string[] = [
    `System prompt of "${breakdown.agentName}" (${breakdown.surface}) built ${breakdown.builtAt}`,
    `Total: ${total} chars, ~${breakdown.totalTokens} tokens (estimate: chars/${CHARS_PER_TOKEN})`,
  ];
  if (breakdown.stableChars !== undefined) {
    const variable = total - breakdown.stableChars;
    lines.push(
      `Cacheable prefix: ${breakdown.stableChars} chars, ~${estimateTokens(breakdown.stableChars)} tokens (${percent(breakdown.stableChars, total)}); per-turn part: ${variable} chars, ~${estimateTokens(variable)} tokens`
    );
  }
  lines.push('', 'Sections (largest first):');
  const sections = [...breakdown.sections].sort((a, b) => b.chars - a.chars);
  for (const section of sections) {
    const cache = section.cached === undefined ? '' : section.cached ? ' (cached)' : ' (per turn)';
    lines.push(
      `- ${section.label} [${section.id}]: ${section.chars} chars, ~${section.tokens} tokens, ${percent(section.chars, total)}${cache}`
    );
  }
  for (const section of sections) {
    if (!section.items?.length) continue;
    lines.push('', `${section.label} — per item (largest first):`);
    const items = [...section.items].sort((a, b) => b.chars - a.chars);
    for (const item of items.slice(0, maxItems)) {
      lines.push(
        `- ${item.name}: ${item.chars} chars, ~${item.tokens} tokens, ${percent(item.chars, total)}${item.detail ? ` (${item.detail})` : ''}`
      );
    }
    if (items.length > maxItems) lines.push(`- … ${items.length - maxItems} more`);
  }
  return lines.join('\n');
}
