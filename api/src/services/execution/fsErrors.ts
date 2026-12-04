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
