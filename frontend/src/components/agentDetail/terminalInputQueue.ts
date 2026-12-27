/**
 * Keystrokes typed while the terminal is (re)connecting. They are kept in order
 * and delivered once the runner answers, instead of being lost.
 */

/** Older input is dropped: replaying it on a screen that moved on is unsafe. */
export const INPUT_QUEUE_TTL_MS = 30_000;
export const INPUT_QUEUE_MAX_CHARS = 256 * 1024;

export class TerminalInputQueue {
  private chunks: string[] = [];
  private length = 0;
  private startedAt = 0;

  push(data: string, now = Date.now()): void {
    // All or nothing: a line missing its beginning is worse than no line.
    if (this.isExpired(now)) this.clear();
    if (this.length + data.length > INPUT_QUEUE_MAX_CHARS) return;
    if (this.chunks.length === 0) this.startedAt = now;
    this.chunks.push(data);
    this.length += data.length;
  }

  /** Empties the queue and returns what is still fresh enough to deliver. */
  take(now = Date.now()): string {
    const data = this.isExpired(now) ? '' : this.chunks.join('');
    this.clear();
    return data;
  }

  clear(): void {
    this.chunks = [];
    this.length = 0;
  }

  private isExpired(now: number): boolean {
    return this.chunks.length > 0 && now - this.startedAt > INPUT_QUEUE_TTL_MS;
  }
}
