import type { RawData } from 'ws';

/** Input accepted while the runner is still being dialled (a large paste fits). */
export const MAX_DIAL_BUFFER_BYTES = 1024 * 1024;

const sizeOf = (data: RawData): number =>
  Array.isArray(data) ? data.reduce((total, part) => total + part.length, 0) : data.byteLength;

/**
 * Holds browser → runner frames until the runner socket opens, then forwards
 * them in order. Dropping them lost every keystroke typed while dialling.
 */
export function createDialBuffer(
  forward: (data: RawData, isBinary: boolean) => void,
  maxBytes = MAX_DIAL_BUFFER_BYTES
) {
  let pending: { data: RawData; isBinary: boolean }[] = [];
  let bytes = 0;
  let isOpen = false;

  return {
    /** False when the frame does not fit: the caller must close, not skip it. */
    send(data: RawData, isBinary: boolean): boolean {
      if (isOpen) {
        forward(data, isBinary);
        return true;
      }
      const size = sizeOf(data);
      if (bytes + size > maxBytes) return false;
      bytes += size;
      pending.push({ data, isBinary });
      return true;
    },
    open(): void {
      isOpen = true;
      const frames = pending;
      pending = [];
      bytes = 0;
      for (const frame of frames) forward(frame.data, frame.isBinary);
    },
  };
}
