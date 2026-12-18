// @ts-nocheck -- type-checked in the app, whose settings allow plain array lookups; kept identical to it.
// Copied from the app (mobile/src/lib/games/checkers.ts) by scripts/sync-game-rules.mjs: don't edit here.
type Difficulty = "Easy" | "Medium" | "Hard";

/*
 * Checkers (English draughts) on the dark squares of an 8×8 board. Captures are compulsory,
 * a capture keeps jumping while it can, and a piece that reaches the far row is crowned and
 * then moves both ways. You (side 0) start at the bottom and move first.
 */

/** 0 empty; 1/2 your man/king; 3/4 the computer's man/king. Index = row * 8 + col, row 0 at the top. */
export type Board = number[];
export type Side = 0 | 1;
/** A move is the squares it passes through; `jumped` lists the squares it takes. */
export type CheckersMove = { path: number[]; jumped: number[] };
export type CheckersState = { board: Board; turn: Side; winner?: Side | 'draw'; quiet: number; last?: CheckersMove };

export const sideOf = (p: number): Side | null => (p === 0 ? null : p <= 2 ? 0 : 1);
export const isKing = (p: number) => p === 2 || p === 4;
const at = (r: number, c: number) => r * 8 + c;
const inside = (r: number, c: number) => r >= 0 && r < 8 && c >= 0 && c < 8;

export function newCheckers(): CheckersState {
  const board: Board = Array(64).fill(0);
  for (let r = 0; r < 8; r++)
    for (let c = 0; c < 8; c++) {
      if ((r + c) % 2 === 0) continue;
      if (r < 3) board[at(r, c)] = 3;
      if (r > 4) board[at(r, c)] = 1;
    }
  return { board, turn: 0, quiet: 0 };
}

function directions(p: number): [number, number][] {
  if (isKing(p)) return [[-1, -1], [-1, 1], [1, -1], [1, 1]];
  return sideOf(p) === 0 ? [[-1, -1], [-1, 1]] : [[1, -1], [1, 1]];
}

/** Every jump sequence from one square, following each branch to its end. */
function jumpsFrom(board: Board, from: number): CheckersMove[] {
  const out: CheckersMove[] = [];
  const piece = board[from];
  const side = sideOf(piece);
  const walk = (b: Board, sq: number, path: number[], jumped: number[]) => {
    const r = Math.floor(sq / 8);
    const c = sq % 8;
    let more = false;
    for (const [dr, dc] of directions(piece)) {
      const mr = r + dr;
      const mc = c + dc;
      const lr = r + 2 * dr;
      const lc = c + 2 * dc;
      if (!inside(lr, lc)) continue;
      const mid = at(mr, mc);
      const land = at(lr, lc);
      const victim = sideOf(b[mid]);
      if (victim === null || victim === side || b[land] !== 0 || jumped.includes(mid)) continue;
      more = true;
      const nb = b.slice();
      nb[land] = nb[sq];
      nb[sq] = 0;
      // A man that's crowned mid-jump stops there.
      const crowned = !isKing(piece) && (lr === 0 || lr === 7);
      if (crowned) out.push({ path: [...path, land], jumped: [...jumped, mid] });
      else walk(nb, land, [...path, land], [...jumped, mid]);
    }
    if (!more && jumped.length) out.push({ path, jumped });
  };
  walk(board, from, [from], []);
  return out;
}

export function legalMoves(s: CheckersState): CheckersMove[] {
  if (s.winner !== undefined) return [];
  const jumps: CheckersMove[] = [];
  const steps: CheckersMove[] = [];
  for (let sq = 0; sq < 64; sq++) {
    const p = s.board[sq];
    if (sideOf(p) !== s.turn) continue;
    jumps.push(...jumpsFrom(s.board, sq));
    if (jumps.length) continue;
    const r = Math.floor(sq / 8);
    const c = sq % 8;
    for (const [dr, dc] of directions(p)) {
      if (inside(r + dr, c + dc) && s.board[at(r + dr, c + dc)] === 0) steps.push({ path: [sq, at(r + dr, c + dc)], jumped: [] });
    }
  }
  return jumps.length ? jumps : steps;
}

/** 40 moves each without a capture or a man moving is a draw. */
const DRAW_AFTER = 80;

export function play(s: CheckersState, m: CheckersMove): CheckersState {
  const board = s.board.slice();
  const from = m.path[0];
  const to = m.path[m.path.length - 1];
  let piece = board[from];
  const manMoved = !isKing(piece);
  board[from] = 0;
  for (const j of m.jumped) board[j] = 0;
  const row = Math.floor(to / 8);
  if (piece === 1 && row === 0) piece = 2;
  if (piece === 3 && row === 7) piece = 4;
  board[to] = piece;
  const next: CheckersState = { board, turn: s.turn === 0 ? 1 : 0, quiet: m.jumped.length || manMoved ? 0 : s.quiet + 1, last: m };
  if (!legalMoves(next).length) next.winner = s.turn;
  else if (next.quiet >= DRAW_AFTER) next.winner = 'draw';
  return next;
}

export function count(board: Board, side: Side) {
  let men = 0;
  let kings = 0;
  for (const p of board) {
    if (sideOf(p) !== side) continue;
    if (isKing(p)) kings++;
    else men++;
  }
  return { men, kings };
}

/** Score for the computer (side 1): material, kings worth more, men pushed forward, the centre. */
function evaluate(s: CheckersState): number {
  if (s.winner === 1) return 10_000;
  if (s.winner === 0) return -10_000;
  if (s.winner === 'draw') return 0;
  let score = 0;
  for (let sq = 0; sq < 64; sq++) {
    const p = s.board[sq];
    if (!p) continue;
    const r = Math.floor(sq / 8);
    const c = sq % 8;
    const centre = c >= 2 && c <= 5 && r >= 2 && r <= 5 ? 4 : 0;
    let v = isKing(p) ? 175 : 100 + (sideOf(p) === 1 ? r : 7 - r) * 4;
    v += centre;
    // Men on the back row guard against the other side crowning.
    if (!isKing(p) && ((p === 3 && r === 0) || (p === 1 && r === 7))) v += 6;
    score += sideOf(p) === 1 ? v : -v;
  }
  return score;
}

function search(s: CheckersState, depth: number, alpha: number, beta: number): number {
  const sign = s.turn === 1 ? 1 : -1;
  if (s.winner !== undefined || depth <= 0) {
    // A quicker win (more depth left) scores higher for the winner.
    const v = evaluate(s) + (s.winner === 1 ? depth : s.winner === 0 ? -depth : 0);
    return sign * v;
  }
  let best = -Infinity;
  for (const m of legalMoves(s)) {
    const v = -search(play(s, m), depth - 1, -beta, -alpha);
    if (v > best) best = v;
    if (v > alpha) alpha = v;
    if (alpha >= beta) break;
  }
  return best;
}

const LEVELS: Record<Difficulty, { depth: number; noise: number }> = {
  Easy: { depth: 1, noise: 90 },
  Medium: { depth: 3, noise: 20 },
  Hard: { depth: 6, noise: 0 },
};

/** The computer's move for the side to play. */
export function computerMove(s: CheckersState, level: Difficulty): CheckersMove | null {
  const moves = legalMoves(s);
  if (moves.length <= 1) return moves[0] ?? null;
  const { depth, noise } = LEVELS[level];
  let best = moves[0];
  let bestScore = -Infinity;
  for (const m of moves) {
    const v = -search(play(s, m), depth - 1, -Infinity, noise ? Infinity : -bestScore) + (Math.random() - 0.5) * noise;
    if (v > bestScore) {
      bestScore = v;
      best = m;
    }
  }
  return best;
}

/* ---------- online ---------- */

/** The same square seen from the other side of the board. */
const across = (sq: number) => 63 - sq;
/** A piece seen from the other side: theirs becomes "mine". */
const swapPiece = (p: number) => (p === 0 ? 0 : p <= 2 ? p + 2 : p - 2);

/**
 * The board as one player sees it: everyone plays from the bottom as side 0 (red), so the
 * second player's board is turned round and the colours swapped.
 */
export function rotateCheckers(s: CheckersState, seat: number): CheckersState {
  if (seat === 0) return s;
  return {
    board: s.board.map((_, sq) => swapPiece(s.board[across(sq)])),
    turn: s.turn === 0 ? 1 : 0,
    winner: s.winner === undefined || s.winner === 'draw' ? s.winner : s.winner === 0 ? 1 : 0,
    quiet: s.quiet,
    last: s.last && { path: s.last.path.map(across), jumped: s.last.jumped.map(across) },
  };
}

/** A move sent by a player, as the squares they tapped on their (turned) board; null if it isn't legal. */
export function checkersMove(s: CheckersState, seat: number, path: number[]): CheckersState | null {
  if (s.winner !== undefined || s.turn !== seat) return null;
  const real = seat === 0 ? path : path.map(across);
  const m = legalMoves(s).find((x) => x.path.length === real.length && x.path.every((sq, i) => sq === real[i]));
  return m ? play(s, m) : null;
}

/** How long a move takes to watch: one slide per hop. */
export const checkersReplayMs = (s: CheckersState) => (s.last ? (s.last.path.length - 1) * 260 + 400 : 0);
