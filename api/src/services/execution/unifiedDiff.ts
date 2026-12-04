// ─── Short unified diff for edit_file results (ADR sandbox-agentic-loop, lot 2 §5) ─
//
// The runner's /fs/edit returns a diff built with Python's difflib. The API-side
// fallback (ExecutionProvider.editFile = readFile + writeFile) needs the same
// output, so the model sees what changed whichever path served the call.
//
// An edit changes a few lines of a file that can be long. The algorithm trims
// the common prefix and suffix first, then runs an LCS on the (small) middle.
// When the middle is too big for a quadratic LCS (a replace_all over a large
// file), it is shown as one removed block and one added block: still a valid
// diff, only less minimal. The output is capped in characters.

export const DIFF_CONTEXT_LINES = 3;
export const MAX_DIFF_CHARS = 4000;
/** Upper bound for the LCS table (rows × cols) on the changed middle. */
const MAX_LCS_CELLS = 1_000_000;

type Op = { kind: ' ' | '-' | '+'; text: string };

/** Split into lines without terminators. A trailing newline does not add an empty line. */
function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function lcsOps(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;
  if (n === 0) return b.map(text => ({ kind: '+', text }));
  if (m === 0) return a.map(text => ({ kind: '-', text }));
  if (n * m > MAX_LCS_CELLS) {
    return [
      ...a.map(text => ({ kind: '-' as const, text })),
      ...b.map(text => ({ kind: '+' as const, text })),
    ];
  }
  // dp[i][j] = LCS length of a[i..] and b[j..], flattened.
  const w = m + 1;
  const dp = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] =
        a[i] === b[j]
          ? dp[(i + 1) * w + j + 1] + 1
          : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ kind: ' ', text: a[i] });
      i++;
      j++;
    } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) {
      ops.push({ kind: '-', text: a[i++] });
    } else {
      ops.push({ kind: '+', text: b[j++] });
    }
  }
  while (i < n) ops.push({ kind: '-', text: a[i++] });
  while (j < m) ops.push({ kind: '+', text: b[j++] });
  return ops;
}

function diffOps(a: string[], b: string[]): Op[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  return [
    ...a.slice(0, start).map(text => ({ kind: ' ' as const, text })),
    ...lcsOps(a.slice(start, endA), b.slice(start, endB)),
    ...a.slice(endA).map(text => ({ kind: ' ' as const, text })),
  ];
}

/** `@@ -start,count` uses start 0 for an empty range, like GNU diff. */
function range(start: number, count: number): string {
  if (count === 0) return `${start},0`;
  return count === 1 ? `${start + 1}` : `${start + 1},${count}`;
}

/**
 * Unified diff of two texts, `context` unchanged lines around each change.
 * Returns '' when the texts have the same lines. CR of CRLF files is not shown.
 */
export function unifiedDiff(
  path: string,
  before: string,
  after: string,
  context = DIFF_CONTEXT_LINES
): string {
  const ops = diffOps(splitLines(before), splitLines(after));
  const changed: number[] = [];
  ops.forEach((op, i) => {
    if (op.kind !== ' ') changed.push(i);
  });
  if (changed.length === 0) return '';

  // Group changed ops into hunks: two changes share a hunk when the unchanged
  // run between them is at most 2 × context lines.
  const hunks: Array<[number, number]> = [];
  let hStart = Math.max(0, changed[0] - context);
  let hEnd = Math.min(ops.length, changed[0] + 1 + context);
  for (const idx of changed.slice(1)) {
    if (idx - context <= hEnd) {
      hEnd = Math.min(ops.length, idx + 1 + context);
    } else {
      hunks.push([hStart, hEnd]);
      hStart = idx - context;
      hEnd = Math.min(ops.length, idx + 1 + context);
    }
  }
  hunks.push([hStart, hEnd]);

  // Line numbers before each op, to label hunk headers.
  const aLine: number[] = [];
  const bLine: number[] = [];
  let la = 0;
  let lb = 0;
  for (const op of ops) {
    aLine.push(la);
    bLine.push(lb);
    if (op.kind !== '+') la++;
    if (op.kind !== '-') lb++;
  }

  const out: string[] = [`--- a/${path}`, `+++ b/${path}`];
  for (const [s, e] of hunks) {
    const slice = ops.slice(s, e);
    const countA = slice.filter(op => op.kind !== '+').length;
    const countB = slice.filter(op => op.kind !== '-').length;
    out.push(`@@ -${range(aLine[s], countA)} +${range(bLine[s], countB)} @@`);
    for (const op of slice) out.push(op.kind + op.text.replace(/\r$/, ''));
  }
  let diff = out.join('\n') + '\n';
  if (diff.length > MAX_DIFF_CHARS) diff = diff.slice(0, MAX_DIFF_CHARS) + '\n… (diff truncated)\n';
  return diff;
}
