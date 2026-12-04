// ─── Typed file-operation errors (ADR sandbox-agentic-loop, lot 4 §13) ──────
//
// Mirrors the codes returned by the runner's native file API
// (runner-service/src/fs_ops.py). The shell fallback and the default
// ExecutionProvider.editFile raise the same codes, so callers can branch on
// `err.code` whichever path served the call.

export const FS_ERROR_CODES = [
  'NOT_FOUND',
  'IS_DIRECTORY',
  'NOT_A_DIRECTORY',
  'TOO_LARGE',
  'BINARY',
  'NO_MATCH',
  'AMBIGUOUS_MATCH',
  'PATH_FORBIDDEN',
  'INVALID_ARGUMENT',
  'PERMISSION_DENIED',
  'NO_WORKSPACE',
  'IO_ERROR',
] as const;

export type FsErrorCode = (typeof FS_ERROR_CODES)[number];

export function isFsErrorCode(value: unknown): value is FsErrorCode {
  return typeof value === 'string' && (FS_ERROR_CODES as readonly string[]).includes(value);
}

export class FsError extends Error {
  readonly code: FsErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: FsErrorCode, message: string, details: Record<string, unknown> = {}) {
    // The code leads the message so a model reading the tool error sees it.
    super(`${code}: ${message}`);
    this.name = 'FsError';
    this.code = code;
    this.details = details;
  }
}

/** Result of an edit: count of replacements plus a short unified diff. */
export interface EditFileResult {
  path: string;
  replacements: number;
  diff: string;
}

/**
 * Pure string replacement used by the API-side edit fallback. Same contract as
 * runner `/fs/edit`: NO_MATCH, AMBIGUOUS_MATCH (unless replaceAll), LF→CRLF
 * retry for CRLF files.
 */
export function applyEdit(
  content: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
  path: string
): { content: string; replacements: number } {
  if (oldString === '') throw new FsError('INVALID_ARGUMENT', 'old_string must not be empty');
  if (oldString === newString) {
    throw new FsError('INVALID_ARGUMENT', 'old_string and new_string are identical');
  }
  if (content.includes('\0')) throw new FsError('BINARY', `binary file: ${path}`);
  let oldS = oldString;
  let newS = newString;
  let count = content.split(oldS).length - 1;
  if (count === 0 && content.includes('\r\n') && oldS.includes('\n') && !oldS.includes('\r\n')) {
    oldS = oldS.replace(/\n/g, '\r\n');
    newS = newS.replace(/\n/g, '\r\n');
    count = content.split(oldS).length - 1;
  }
  if (count === 0) throw new FsError('NO_MATCH', `old_string not found in ${path}`);
  if (count > 1 && !replaceAll) {
    throw new FsError(
      'AMBIGUOUS_MATCH',
      `old_string occurs ${count} times in ${path}; add context or set replace_all`,
      { occurrences: count }
    );
  }
  if (replaceAll) return { content: content.split(oldS).join(newS), replacements: count };
  const i = content.indexOf(oldS);
  return {
    content: content.slice(0, i) + newS + content.slice(i + oldS.length),
    replacements: 1,
  };
}

// ─── NO_MATCH hint: where old_string most likely was ─────────────────────────

/** Bigram Dice coefficient on whitespace-collapsed text, 0..1. */
function similarity(a: string, b: string): number {
  const x = a.replace(/\s+/g, ' ').trim();
  const y = b.replace(/\s+/g, ' ').trim();
  if (x === y) return 1;
  if (x.length < 2 || y.length < 2) return 0;
  const grams = new Map<string, number>();
  for (let i = 0; i < x.length - 1; i++) {
    const g = x.slice(i, i + 2);
    grams.set(g, (grams.get(g) ?? 0) + 1);
  }
  let common = 0;
  for (let i = 0; i < y.length - 1; i++) {
    const g = y.slice(i, i + 2);
    const n = grams.get(g) ?? 0;
    if (n > 0) {
      grams.set(g, n - 1);
      common++;
    }
  }
  return (2 * common) / (x.length - 1 + (y.length - 1));
}

const HINT_MIN_SCORE = 0.5;
const HINT_MAX_CANDIDATES = 3;
const HINT_MAX_LINES = 6;
const HINT_MAX_LINE_CHARS = 200;

/**
 * Explain a NO_MATCH: the file lines closest to old_string, numbered like
 * read_file, so the model can copy the exact text. Scores each file line
 * against the first non-blank line of old_string (whitespace-insensitive, so an
 * indentation mismatch scores 1). Returns '' when nothing is close enough.
 */
export function closestMatchHint(content: string, oldString: string): string {
  const oldLines = oldString.split('\n');
  const anchorIdx = oldLines.findIndex(l => l.trim() !== '');
  if (anchorIdx < 0) return '';
  const anchor = oldLines[anchorIdx];
  const lines = content.split('\n');
  const scored: Array<{ line: number; score: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === '') continue;
    const score = similarity(lines[i], anchor);
    if (score >= HINT_MIN_SCORE) scored.push({ line: i, score });
  }
  if (scored.length === 0) return '';
  scored.sort((p, q) => q.score - p.score || p.line - q.line);
  const span = Math.min(Math.max(oldLines.length, 1), HINT_MAX_LINES);
  const blocks = scored.slice(0, HINT_MAX_CANDIDATES).map(({ line }) => {
    const first = Math.max(0, line - anchorIdx);
    const last = Math.min(lines.length, first + span);
    return lines
      .slice(first, last)
      .map((text, k) => {
        const t = text.replace(/\r$/, '');
        const shown = t.length > HINT_MAX_LINE_CHARS ? t.slice(0, HINT_MAX_LINE_CHARS) + '…' : t;
        return `${String(first + k + 1).padStart(6)}\t${shown}`;
      })
      .join('\n');
  });
  return (
    'Closest lines in the file (line number, tab, exact text; check whitespace and indentation):\n' +
    blocks.join('\n  ...\n')
  );
}
