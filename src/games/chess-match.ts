// @ts-nocheck -- type-checked in the app, whose settings allow plain array lookups; kept identical to it.
// Copied from the app (mobile/src/lib/games/chess-match.ts) by scripts/sync-game-rules.mjs: don't edit here.
import { Chess } from 'chess.js';

import { computerMove } from "./chess-ai.js";

/*
 * Chess between two people online. The server keeps the moves and checks each one with
 * chess.js, the same as the app. Seat 0 (whoever started the match) plays White.
 */

export type ChessMatchState = {
  /** Every move so far, as from+to(+promotion), e.g. "e2e4" or "e7e8q". */
  moves: string[];
  /** Whose move: seat 0 is White. */
  turn: number;
  /** The seat that won, or -1 for a draw. */
  winner?: number;
  /** Why it ended, in a few words. */
  why?: string;
  /** Your colour, filled in for each player's view. */
  mine?: 'w' | 'b';
};

export type ChessMove = { from: string; to: string; promotion?: 'q' | 'r' | 'b' | 'n' };

export const createChessMatch = (): ChessMatchState => ({ moves: [], turn: 0 });

/** The game so far, replayed. */
export function chessOf(s: Pick<ChessMatchState, 'moves'>) {
  const c = new Chess();
  for (const m of s.moves) c.move(m);
  return c;
}

/** Plays a move for the seat whose turn it is; null if it isn't legal. */
export function chessMove(s: ChessMatchState, seat: number, m: ChessMove): ChessMatchState | null {
  if (s.winner !== undefined || s.turn !== seat) return null;
  const c = chessOf(s);
  try {
    c.move({ from: m.from, to: m.to, promotion: m.promotion });
  } catch {
    return null;
  }
  const next: ChessMatchState = { moves: [...s.moves, m.from + m.to + (m.promotion ?? '')], turn: seat === 0 ? 1 : 0 };
  if (c.isCheckmate()) return { ...next, winner: seat, why: 'Checkmate' };
  if (c.isStalemate()) return { ...next, winner: -1, why: 'Stalemate' };
  if (c.isInsufficientMaterial()) return { ...next, winner: -1, why: 'Not enough pieces to checkmate' };
  if (c.isThreefoldRepetition()) return { ...next, winner: -1, why: 'Same position three times' };
  if (c.isDraw()) return { ...next, winner: -1, why: '50 moves without a capture or pawn move' };
  return next;
}

/** The computer's move for whoever's turn it is (a player who went quiet, or left). */
export function chessBot(s: ChessMatchState): ChessMove | null {
  return computerMove(chessOf(s).fen(), 'Medium');
}

/** Each player sees themselves as seat 0, with their colour. */
export function rotateChess(s: ChessMatchState, seat: number): ChessMatchState {
  const rot = (i: number) => (i - seat + 2) % 2;
  return { ...s, turn: rot(s.turn), winner: s.winner === undefined || s.winner < 0 ? s.winner : rot(s.winner), mine: seat === 0 ? 'w' : 'b' };
}

export const chessReplayMs = () => 400;
