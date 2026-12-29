export interface Grid {
  cols: number;
  rows: number;
}

export const sameGrid = (a: Grid | null, b: Grid | null) =>
  !!a && !!b && a.cols === b.cols && a.rows === b.rows;

/** One viewer's requests for the shared PTY, including the initial handshake. */
export class TerminalGrid {
  size: Grid | null = null;
  private lastClaim: Grid | null;
  private pending: boolean;

  constructor(initial: Grid | null = null) {
    this.lastClaim = initial;
    this.pending = !!initial;
  }

  receive(size: Grid) {
    this.size = size;
    this.pending = false;
  }

  claim(ws: Pick<WebSocket, 'send'>, grid: Grid, force: boolean) {
    // Typing can reclaim the grid from another viewer. While the runner
    // answers, do not put another resize in front of every keystroke.
    if (sameGrid(this.lastClaim, grid) && (this.pending || !force)) return;
    this.lastClaim = grid;
    if (!this.pending && sameGrid(this.size, grid)) return;
    ws.send(JSON.stringify({ type: 'resize', cols: grid.cols, rows: grid.rows }));
    this.pending = true;
  }
}
