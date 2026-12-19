// ─── Offline benchmark of the native tool replay settings (Lot 2) ──────────
//
//   node --import tsx scripts/replay-budget-bench.ts [--json]
//
// Replays a workload through the real code paths (chat.ts round assembly,
// capStoredTraceEntry, replayNativeToolHistory, slideToolResults) and measures
// the prompt every model call would receive, for each replay setting:
//   - input chars/tokens summed over every model call (tokens ≈ chars / 3,
//     the estimate compaction uses);
//   - peak prompt size, and the history replayed at the start of a message;
//   - blind truncations: model calls where _truncateMessagesToFit had to cut
//     the largest messages (possibly the latest result) to fit the window.
// No model is called: duration and success rate need live runs (see the ADR,
// "Mesure" — loop-metrics byLots). Prefill time scales with input tokens, so
// the input column is the offline proxy for the model share of the duration.
//
// Workloads:
//   - `production`: scripts/fixtures/replay-workload.json, 87 native turns from
//     the production logs (tool name + chars sent per result, nothing else).
//     Consecutive turns of one agent are chained: turn n+1 replays turn n's
//     trace (reminders, continuations, resumes);
//   - `synthetic-24`: the 24-result history behind the 66 % figure.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  replayNativeToolHistory,
  toolResultContent,
  toolResultMaxChars,
  capToolResultContent,
} from '../src/services/agentManager/nativeToolHistory.js';
import {
  capStoredTraceEntry,
  type TraceEntryLike,
} from '../src/services/agentManager/toolTraceDigest.js';
import { slideToolResults, type SlidingBudget } from '../src/services/agentManager/inLoopBudget.js';
import { compactionMethods } from '../src/services/agentManager/compaction.js';

const CONTEXT = 131_072;
const SYSTEM_PROMPT_CHARS = 12_000;
/** Output reserve passed to _truncateMessagesToFit (chat.ts › outputReserve). */
const OUTPUT_RESERVE = 8_192;

interface Setting {
  name: string;
  /** Lot 2 on: K across messages (undefined = off, baseline). */
  replayK?: number;
  inLoop?: SlidingBudget;
}

const SETTINGS: Setting[] = [
  { name: 'baseline (Lot 2 off)' },
  { name: 'Lot 2, K=8', replayK: 8 },
  { name: 'Lot 2, K=4', replayK: 4 },
  { name: 'Lot 2, K=8, in-loop 12/12', replayK: 8, inLoop: { keepFull: 12, slack: 12 } },
  { name: 'Lot 2, K=8, in-loop 8/8', replayK: 8, inLoop: { keepFull: 8, slack: 8 } },
  { name: 'Lot 2, K=8, in-loop 4/4', replayK: 8, inLoop: { keepFull: 4, slack: 4 } },
];

type Msg = Record<string, unknown> & { role: string; content?: string };
type Round = Array<[name: string, chars: number]>;
interface Turn {
  agent: number;
  rounds: Round[];
}

/** A result body of about `chars` chars, shaped like the real tool output. */
function resultFor(name: string, chars: number, n: number): TraceEntryLike['result'] {
  const size = Math.max(0, chars - 60);
  if (name === 'read_file') {
    const lines: string[] = [];
    let len = 0;
    for (let i = 1; len < size; i++) {
      const line = `${String(i).padStart(6)}\tconst v${i} = compute(${i});`;
      lines.push(line);
      len += line.length + 1;
    }
    return { success: true, result: lines.join('\n').slice(0, size) };
  }
  if (name === 'run_command') {
    const failed = n % 4 === 0;
    return {
      success: true,
      result: 'o'.repeat(size),
      meta: { exitCode: failed ? 1 : 0 },
    };
  }
  return { success: true, result: 'r'.repeat(size) };
}

function argsFor(name: string, n: number): Record<string, unknown> {
  if (name === 'run_command') return { command: `npm test -- case${n}` };
  if (name === 'write_file') return { path: `src/f${n}.ts`, content: 'w'.repeat(2_000) };
  if (name === 'mcp_call') return { server: 'srv', tool: `tool${n % 7}`, args: { q: `q${n}` } };
  return { path: `src/f${n}.ts` };
}

let idSeq = 0;
const size = (messages: unknown): number => JSON.stringify(messages).length;

interface TurnResult {
  inputChars: number;
  peakChars: number;
  replayedChars: number;
  modelCalls: number;
  truncations: number;
  trace: TraceEntryLike[];
}

/** One message: assemble, then run every round as chat.ts does. */
function runTurn(turn: Turn, previous: Msg[], setting: Setting): TurnResult {
  const base: Msg[] = [
    { role: 'system', content: 's'.repeat(SYSTEM_PROMPT_CHARS) },
    ...previous,
    { role: 'user', content: '[SYSTEM REMINDER] The task is still open.' },
  ];
  const messages = replayNativeToolHistory(
    base,
    CONTEXT,
    setting.replayK === undefined ? {} : { fullResults: setting.replayK }
  ) as Msg[];
  const replayedChars = size(messages) - size(base.filter(m => !m.nativeToolTrace));
  const trace: TraceEntryLike[] = [];
  const traceById = new Map<string, TraceEntryLike>();
  let inputChars = 0;
  let peakChars = 0;
  let modelCalls = 0;
  let truncations = 0;
  const call = () => {
    // Same blind fit as _streamAndContinue: it cuts the largest messages of
    // the loop array in place once the prompt exceeds the window.
    if (compactionMethods._truncateMessagesToFit(messages, CONTEXT, OUTPUT_RESERVE)) truncations++;
    const s = size(messages);
    inputChars += s;
    peakChars = Math.max(peakChars, s);
    modelCalls++;
  };
  call();
  let n = 0;
  for (const round of turn.rounds) {
    const calls = round.map(([name]) => ({
      id: `toolu_${turn.agent}_${idSeq++}`,
      name,
      arguments: argsFor(name, n++),
    }));
    messages.push({ role: 'assistant', content: '', toolCalls: calls });
    const maxChars = toolResultMaxChars(CONTEXT, calls.length);
    calls.forEach((c, i) => {
      const result = resultFor(c.name, round[i][1], n + i);
      const entry: TraceEntryLike = { id: c.id, name: c.name, arguments: c.arguments, result };
      const stored = setting.replayK === undefined ? entry : capStoredTraceEntry(entry);
      trace.push(stored);
      traceById.set(c.id, stored);
      messages.push({
        role: 'tool',
        toolCallId: c.id,
        toolError: !result?.success,
        content: capToolResultContent(toolResultContent(result, Infinity), maxChars),
      });
    });
    if (setting.inLoop) slideToolResults(messages, setting.inLoop, traceById);
    call();
  }
  return { inputChars, peakChars, replayedChars, modelCalls, truncations, trace };
}

interface Totals {
  inputChars: number;
  peakChars: number;
  replayedChars: number;
  modelCalls: number;
  truncations: number;
  longInput: number;
}

function runWorkload(turns: Turn[], setting: Setting): Totals {
  const totals: Totals = {
    inputChars: 0,
    peakChars: 0,
    replayedChars: 0,
    modelCalls: 0,
    truncations: 0,
    longInput: 0,
  };
  const lastByAgent = new Map<number, Msg[]>();
  for (const turn of turns) {
    const previous = lastByAgent.get(turn.agent) ?? [];
    const r = runTurn(turn, previous, setting);
    totals.inputChars += r.inputChars;
    totals.peakChars = Math.max(totals.peakChars, r.peakChars);
    totals.replayedChars += r.replayedChars;
    totals.modelCalls += r.modelCalls;
    totals.truncations += r.truncations;
    if (turn.rounds.length >= 20) totals.longInput += r.inputChars;
    // Keep the last two turns of the agent as history (reminder / resume chain).
    const entry: Msg = { role: 'assistant', content: 'progress report', nativeToolTrace: r.trace };
    lastByAgent.set(turn.agent, [...previous.slice(-2), entry]);
  }
  return totals;
}

function synthetic24(): Msg[] {
  const trace: TraceEntryLike[] = [];
  for (let i = 0; i < 24; i++) {
    trace.push({
      id: `toolu_${i}`,
      name: i % 3 === 2 ? 'run_command' : 'read_file',
      arguments: i % 3 === 2 ? { command: 'npm test' } : { path: `src/f${i}.ts` },
      result: resultFor(i % 3 === 2 ? 'run_command' : 'read_file', 3_000, i),
    });
  }
  return [
    { role: 'user', content: 'Fix the failing test' },
    { role: 'assistant', content: 'done some work', nativeToolTrace: trace },
    { role: 'user', content: '[SYSTEM REMINDER] the task is still open' },
  ];
}

const pct = (v: number, ref: number) => (ref ? `${(((v - ref) / ref) * 100).toFixed(0)} %` : '–');
const ktok = (chars: number) => `${(chars / 3 / 1000).toFixed(0)}k`;

function main(): void {
  const here = dirname(fileURLToPath(import.meta.url));
  const fixture = JSON.parse(
    readFileSync(join(here, 'fixtures', 'replay-workload.json'), 'utf8')
  ) as { turns: Turn[] };
  const turns = fixture.turns;
  const log = console.log;
  console.log = () => {};
  const results = SETTINGS.map(s => ({ setting: s.name, ...runWorkload(turns, s) }));
  console.log = log;
  const synth = SETTINGS.slice(0, 3).map(s => ({
    setting: s.name,
    replayedChars: size(
      replayNativeToolHistory(
        synthetic24(),
        CONTEXT,
        s.replayK === undefined ? {} : { fullResults: s.replayK }
      )
    ),
  }));
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ turns: turns.length, results, synthetic24: synth }, null, 2));
    return;
  }
  const ref = results[0];
  console.log(
    `production workload: ${turns.length} turns, ${ref.modelCalls} model calls per setting\n`
  );
  console.log(
    '| setting | input tokens (all calls) | Δ | turns ≥ 20 rounds | Δ | peak prompt | blind truncations | replayed at message start | Δ |'
  );
  console.log('|---|---|---|---|---|---|---|---|---|');
  for (const r of results) {
    console.log(
      `| ${r.setting} | ${ktok(r.inputChars)} | ${pct(r.inputChars, ref.inputChars)} | ${ktok(r.longInput)} | ${pct(r.longInput, ref.longInput)} | ${ktok(r.peakChars)} | ${r.truncations} | ${ktok(r.replayedChars)} | ${pct(r.replayedChars, ref.replayedChars)} |`
    );
  }
  console.log('\nsynthetic 24-result history, chars replayed:');
  for (const s of synth) {
    console.log(
      `  ${s.setting}: ${s.replayedChars} (${pct(s.replayedChars, synth[0].replayedChars)})`
    );
  }
}

main();
