// @ts-nocheck -- type-checked in the app, whose settings allow plain array lookups; kept identical to it.
// Copied from the app (mobile/src/lib/games/chess-ai.ts) by scripts/sync-game-rules.mjs: don't edit here.
type Difficulty = "Easy" | "Medium" | "Hard";

/*
 * The computer's chess. chess.js runs the game on screen, but it's far too slow to search
 * with, so the computer keeps its own 0x88 board: alpha-beta over material plus where pieces
 * stand, captures followed to the end so it doesn't leave pieces hanging.
 * Easy looks one move ahead with noise, Medium two, Hard four.
 */

/** Pieces: 1 pawn, 2 knight, 3 bishop, 4 rook, 5 queen, 6 king; White positive, Black negative. */
const VALUE = [0, 100, 320, 330, 500, 900, 0];
const MATE = 100_000;

// Where each piece likes to stand, from White's side (row 0 is the 8th rank).
const PAWN = [
  [0, 0, 0, 0, 0, 0, 0, 0],
  [50, 50, 50, 50, 50, 50, 50, 50],
  [10, 10, 20, 30, 30, 20, 10, 10],
  [5, 5, 10, 25, 25, 10, 5, 5],
  [0, 0, 0, 20, 20, 0, 0, 0],
  [5, -5, -10, 0, 0, -10, -5, 5],
  [5, 10, 10, -20, -20, 10, 10, 5],
  [0, 0, 0, 0, 0, 0, 0, 0],
];
const KNIGHT = [
  [-50, -40, -30, -30, -30, -30, -40, -50],
  [-40, -20, 0, 0, 0, 0, -20, -40],
  [-30, 0, 10, 15, 15, 10, 0, -30],
  [-30, 5, 15, 20, 20, 15, 5, -30],
  [-30, 0, 15, 20, 20, 15, 0, -30],
  [-30, 5, 10, 15, 15, 10, 5, -30],
  [-40, -20, 0, 5, 5, 0, -20, -40],
  [-50, -40, -30, -30, -30, -30, -40, -50],
];
const BISHOP = [
  [-20, -10, -10, -10, -10, -10, -10, -20],
  [-10, 0, 0, 0, 0, 0, 0, -10],
  [-10, 0, 5, 10, 10, 5, 0, -10],
  [-10, 5, 5, 10, 10, 5, 5, -10],
  [-10, 0, 10, 10, 10, 10, 0, -10],
  [-10, 10, 10, 10, 10, 10, 10, -10],
  [-10, 5, 0, 0, 0, 0, 5, -10],
  [-20, -10, -10, -10, -10, -10, -10, -20],
];
const ROOK = [
  [0, 0, 0, 0, 0, 0, 0, 0],
  [5, 10, 10, 10, 10, 10, 10, 5],
  [-5, 0, 0, 0, 0, 0, 0, -5],
  [-5, 0, 0, 0, 0, 0, 0, -5],
  [-5, 0, 0, 0, 0, 0, 0, -5],
  [-5, 0, 0, 0, 0, 0, 0, -5],
  [-5, 0, 0, 0, 0, 0, 0, -5],
  [0, 0, 0, 5, 5, 0, 0, 0],
];
const QUEEN = [
  [-20, -10, -10, -5, -5, -10, -10, -20],
  [-10, 0, 0, 0, 0, 0, 0, -10],
  [-10, 0, 5, 5, 5, 5, 0, -10],
  [-5, 0, 5, 5, 5, 5, 0, -5],
  [0, 0, 5, 5, 5, 5, 0, -5],
  [-10, 5, 5, 5, 5, 5, 0, -10],
  [-10, 0, 5, 0, 0, 0, 0, -10],
  [-20, -10, -10, -5, -5, -10, -10, -20],
];
const KING = [
  [-30, -40, -40, -50, -50, -40, -40, -30],
  [-30, -40, -40, -50, -50, -40, -40, -30],
  [-30, -40, -40, -50, -50, -40, -40, -30],
  [-30, -40, -40, -50, -50, -40, -40, -30],
  [-20, -30, -30, -40, -40, -30, -30, -20],
  [-10, -20, -20, -20, -20, -20, -20, -10],
  [20, 20, 0, 0, 0, 0, 20, 20],
  [20, 30, 10, 0, 0, 10, 30, 20],
];
const PLACE = [[], PAWN, KNIGHT, BISHOP, ROOK, QUEEN, KING];

/* Squares are row * 16 + col (0x88), row 0 = the 8th rank, so off-board is `sq & 0x88`. */
const KNIGHT_STEPS = [-33, -31, -18, -14, 14, 18, 31, 33];
const KING_STEPS = [-17, -16, -15, -1, 1, 15, 16, 17];
const DIAGONAL = [-17, -15, 15, 17];
const STRAIGHT = [-16, -1, 1, 16];
const E1 = 116;
const E8 = 4;
/** Which castling rights a move from or to a square takes away (1 K, 2 Q, 4 k, 8 q). */
const CASTLE_MASK = new Array<number>(128).fill(15);
CASTLE_MASK[E1] = 12;
CASTLE_MASK[119] = 14;
CASTLE_MASK[112] = 13;
CASTLE_MASK[E8] = 3;
CASTLE_MASK[7] = 11;
CASTLE_MASK[0] = 7;

/** A move: from, to, the piece promoted to (0 if none), and kind (1 double push, 2 en passant, 3 castle). */
type M = { from: number; to: number; promo: number; kind: number; order: number };
type Undo = { captured: number; castle: number; ep: number; kings: [number, number] };

class Position {
  board = new Int8Array(128);
  side = 1;
  castle = 0;
  ep = -1;
  kings: [number, number] = [0, 0]; // [white, black]

  constructor(fen: string) {
    const [place, turn, castle, ep] = fen.split(' ');
    let row = 0;
    let col = 0;
    for (const ch of place!) {
      if (ch === '/') {
        row++;
        col = 0;
      } else if (ch >= '1' && ch <= '8') col += Number(ch);
      else {
        const type = 'pnbrqk'.indexOf(ch.toLowerCase()) + 1;
        const sq = row * 16 + col;
        this.board[sq] = ch === ch.toUpperCase() ? type : -type;
        if (type === 6) this.kings[ch === 'K' ? 0 : 1] = sq;
        col++;
      }
    }
    this.side = turn === 'b' ? -1 : 1;
    for (const [ch, bit] of [['K', 1], ['Q', 2], ['k', 4], ['q', 8]] as const) if (castle?.includes(ch)) this.castle |= bit;
    this.ep = ep && ep !== '-' ? squareOf(ep) : -1;
  }

  /** Is `sq` attacked by `by` (1 White, -1 Black)? */
  attacked(sq: number, by: number): boolean {
    const b = this.board;
    const pawnFrom = by === 1 ? [sq + 15, sq + 17] : [sq - 15, sq - 17];
    for (const f of pawnFrom) if (!(f & 0x88) && b[f] === by) return true;
    for (const d of KNIGHT_STEPS) {
      const f = sq + d;
      if (!(f & 0x88) && b[f] === 2 * by) return true;
    }
    for (const d of KING_STEPS) {
      const f = sq + d;
      if (!(f & 0x88) && b[f] === 6 * by) return true;
    }
    for (const d of DIAGONAL) {
      for (let f = sq + d; !(f & 0x88); f += d) {
        const p = b[f]!;
        if (!p) continue;
        if (p === 3 * by || p === 5 * by) return true;
        break;
      }
    }
    for (const d of STRAIGHT) {
      for (let f = sq + d; !(f & 0x88); f += d) {
        const p = b[f]!;
        if (!p) continue;
        if (p === 4 * by || p === 5 * by) return true;
        break;
      }
    }
    return false;
  }

  inCheck(side = this.side) {
    return this.attacked(this.kings[side === 1 ? 0 : 1], -side);
  }

  /** Moves that may leave the king in check; `make` turns those down. */
  moves(capturesOnly = false): M[] {
    const out: M[] = [];
    const b = this.board;
    const us = this.side;
    const add = (from: number, to: number, promo = 0, kind = 0) => {
      const victim = kind === 2 ? 1 : Math.abs(b[to]!);
      const order = (victim ? 10 * VALUE[victim]! - VALUE[Math.abs(b[from]!)]! + 1000 : 0) + (promo ? VALUE[promo]! : 0);
      out.push({ from, to, promo, kind, order });
    };
    for (let sq = 0; sq < 128; sq++) {
      if (sq & 0x88) {
        sq += 7;
        continue;
      }
      const p = b[sq]! * us;
      if (p <= 0) continue;
      if (p === 1) {
        const dir = -16 * us;
        const lastRow = us === 1 ? 0 : 7;
        const startRow = us === 1 ? 6 : 1;
        const push = (to: number, kind = 0) => {
          if (to >> 4 === lastRow) for (const promo of [5, 2, 4, 3]) add(sq, to, promo, kind);
          else add(sq, to, 0, kind);
        };
        const one = sq + dir;
        if (!(one & 0x88) && !b[one]) {
          if (!capturesOnly || one >> 4 === lastRow) push(one);
          if (!capturesOnly && sq >> 4 === startRow && !b[one + dir]) add(sq, one + dir, 0, 1);
        }
        for (const side of [-1, 1]) {
          const to = one + side;
          if (to & 0x88) continue;
          if (b[to]! * us < 0) push(to);
          else if (to === this.ep) add(sq, to, 0, 2);
        }
        continue;
      }
      const steps = p === 2 ? KNIGHT_STEPS : p === 6 ? KING_STEPS : p === 3 ? DIAGONAL : p === 4 ? STRAIGHT : KING_STEPS;
      const slides = p >= 3 && p <= 5;
      for (const d of steps) {
        for (let to = sq + d; !(to & 0x88); to += d) {
          const t = b[to]! * us;
          if (t > 0) break;
          if (t < 0 || !capturesOnly) add(sq, to);
          if (t < 0 || !slides) break;
        }
      }
      if (p === 6 && !capturesOnly) {
        const home = us === 1 ? E1 : E8;
        const [kBit, qBit] = us === 1 ? [1, 2] : [4, 8];
        if (sq === home && !this.attacked(home, -us)) {
          if (this.castle & kBit && !b[home + 1] && !b[home + 2] && !this.attacked(home + 1, -us) && !this.attacked(home + 2, -us)) add(sq, home + 2, 0, 3);
          if (this.castle & qBit && !b[home - 1] && !b[home - 2] && !b[home - 3] && !this.attacked(home - 1, -us) && !this.attacked(home - 2, -us))
            add(sq, home - 2, 0, 3);
        }
      }
    }
    return out.sort((a, c) => c.order - a.order);
  }

  /** Plays a move; returns null (and leaves the position as it was) if it leaves the king in check. */
  make(m: M): Undo | null {
    const b = this.board;
    const us = this.side;
    const undo: Undo = { captured: b[m.to]!, castle: this.castle, ep: this.ep, kings: [this.kings[0], this.kings[1]] };
    const piece = b[m.from]!;
    b[m.to] = m.promo ? m.promo * us : piece;
    b[m.from] = 0;
    if (m.kind === 2) b[m.to + 16 * us] = 0;
    if (m.kind === 3) {
      const [rookFrom, rookTo] = m.to > m.from ? [m.from + 3, m.from + 1] : [m.from - 4, m.from - 1];
      b[rookTo] = b[rookFrom]!;
      b[rookFrom] = 0;
    }
    if (Math.abs(piece) === 6) this.kings[us === 1 ? 0 : 1] = m.to;
    this.castle &= CASTLE_MASK[m.from]! & CASTLE_MASK[m.to]!;
    this.ep = m.kind === 1 ? m.from - 16 * us : -1;
    this.side = -us;
    if (this.inCheck(us)) {
      this.unmake(m, undo);
      return null;
    }
    return undo;
  }

  unmake(m: M, u: Undo) {
    const b = this.board;
    this.side = -this.side;
    const us = this.side;
    b[m.from] = m.promo ? us : b[m.to]!;
    b[m.to] = u.captured;
    if (m.kind === 2) b[m.to + 16 * us] = -us;
    if (m.kind === 3) {
      const [rookFrom, rookTo] = m.to > m.from ? [m.from + 3, m.from + 1] : [m.from - 4, m.from - 1];
      b[rookFrom] = b[rookTo]!;
      b[rookTo] = 0;
    }
    this.castle = u.castle;
    this.ep = u.ep;
    this.kings = u.kings;
  }

  /** The score for the side to move. */
  evaluate() {
    let score = 0;
    const b = this.board;
    for (let sq = 0; sq < 128; sq++) {
      if (sq & 0x88) {
        sq += 7;
        continue;
      }
      const p = b[sq]!;
      if (!p) continue;
      const type = Math.abs(p);
      const row = sq >> 4;
      const v = VALUE[type]! + PLACE[type]![p > 0 ? row : 7 - row]![sq & 7]!;
      score += p > 0 ? v : -v;
    }
    return score * this.side;
  }
}

const squareOf = (name: string) => (8 - Number(name[1])) * 16 + (name.charCodeAt(0) - 97);
const nameOf = (sq: number) => String.fromCharCode(97 + (sq & 7)) + (8 - (sq >> 4));

/** Keeps taking while it pays, so a search doesn't stop halfway through a trade. */
function quiet(pos: Position, alpha: number, beta: number, depth: number): number {
  const stand = pos.evaluate();
  if (depth === 0 || stand >= beta) return stand;
  if (stand > alpha) alpha = stand;
  for (const m of pos.moves(true)) {
    const u = pos.make(m);
    if (!u) continue;
    const s = -quiet(pos, -beta, -alpha, depth - 1);
    pos.unmake(m, u);
    if (s >= beta) return s;
    if (s > alpha) alpha = s;
  }
  return alpha;
}

function search(pos: Position, depth: number, alpha: number, beta: number, captures: boolean): number {
  if (depth === 0) return captures ? quiet(pos, alpha, beta, 6) : pos.evaluate();
  let best = -Infinity;
  for (const m of pos.moves()) {
    const u = pos.make(m);
    if (!u) continue;
    const s = -search(pos, depth - 1, -beta, -alpha, captures);
    pos.unmake(m, u);
    if (s > best) best = s;
    if (s > alpha) alpha = s;
    if (alpha >= beta) break;
  }
  // No legal move: mated (sooner is worse) or stalemate.
  if (best === -Infinity) return pos.inCheck() ? -MATE - depth : 0;
  return best;
}

const LEVELS: Record<Difficulty, { depth: number; noise: number; captures: boolean }> = {
  Easy: { depth: 0, noise: 120, captures: false },
  Medium: { depth: 1, noise: 25, captures: true },
  Hard: { depth: 3, noise: 0, captures: true },
};

export type ComputerMove = { from: string; to: string; promotion?: 'q' | 'r' | 'b' | 'n' };

/** The computer's move for whoever's turn it is in this position (FEN), or null when it has none. */
export function computerMove(fen: string, level: Difficulty): ComputerMove | null {
  const pos = new Position(fen);
  const { depth, noise, captures } = LEVELS[level];
  let best: M | null = null;
  let bestScore = -Infinity;
  for (const m of pos.moves()) {
    const u = pos.make(m);
    if (!u) continue;
    // Without noise, anything no better than the best so far can be cut short.
    const s = -search(pos, depth, -Infinity, noise ? Infinity : -bestScore, captures) + (Math.random() - 0.5) * noise;
    pos.unmake(m, u);
    if (s > bestScore) {
      bestScore = s;
      best = m;
    }
  }
  if (!best) return null;
  return { from: nameOf(best.from), to: nameOf(best.to), promotion: best.promo ? (['', '', 'n', 'b', 'r', 'q'][best.promo] as 'q') : undefined };
}
