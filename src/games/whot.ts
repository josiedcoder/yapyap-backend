// @ts-nocheck -- type-checked in the app, whose settings allow plain array lookups; kept identical to it.
// Copied from the app (mobile/src/lib/games/whot.ts): the server runs the same rules for online matches. Keep them in step.
/**
 * Whot rules, kept free of UI so the same logic can later run on the server
 * for real matches. Rules used (the common Nigerian house rules):
 *
 * - Match the top card's shape or number. A Whot (20) goes on anything.
 * - 1  Hold on: everyone else holds, you play again.
 * - 2  Pick two: the next player picks two and misses their turn.
 * - 5  Pick three: the next player picks three and misses their turn.
 * - 8  Suspension: the next player misses their turn.
 * - 14 General market: everyone else picks one, you play again.
 * - 20 Whot: you ask for a shape; the next player must play that shape or a Whot.
 * - Can't play? Go to market (pick one) and your turn ends.
 * - First to finish their cards wins ("Check up!").
 */

export type Shape = 'circle' | 'triangle' | 'cross' | 'square' | 'star' | 'whot';
export type Card = { id: string; shape: Shape; n: number };
export const shapes: Exclude<Shape, 'whot'>[] = ['circle', 'triangle', 'cross', 'square', 'star'];

const numbers: Record<Exclude<Shape, 'whot'>, number[]> = {
  circle: [1, 2, 3, 4, 5, 7, 8, 10, 11, 12, 13, 14],
  triangle: [1, 2, 3, 4, 5, 7, 8, 10, 11, 12, 13, 14],
  cross: [1, 2, 3, 5, 7, 10, 11, 13, 14],
  square: [1, 2, 3, 5, 7, 10, 11, 13, 14],
  star: [1, 2, 3, 4, 5, 7, 8],
};

/** The 54-card pack, shuffled. */
export function newDeck(random = Math.random): Card[] {
  const cards: Card[] = [];
  for (const shape of shapes) for (const n of numbers[shape]) cards.push({ id: `${shape}-${n}`, shape, n });
  for (let i = 1; i <= 5; i++) cards.push({ id: `whot-${i}`, shape: 'whot', n: 20 });
  for (let i = cards.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [cards[i], cards[j]] = [cards[j], cards[i]];
  }
  return cards;
}

export type Event =
  | { kind: 'play'; seat: number; card: Card; request?: Shape }
  | { kind: 'market'; seat: number; count: number; reason?: 'pick2' | 'pick3' | 'general' }
  | { kind: 'skip'; seat: number }
  | { kind: 'reshuffle' };

export type WhotState = {
  hands: Card[][];
  market: Card[];
  pile: Card[];
  turn: number;
  /** Shape asked for by the last Whot. */
  request?: Shape;
  winner?: number;
  /** What just happened, newest last; the screen turns this into the status line. */
  events: Event[];
};

export function deal(players: number, perHand = 5, random = Math.random): WhotState {
  const deck = newDeck(random);
  const hands = Array.from({ length: players }, () => deck.splice(0, perHand));
  // The first card on the pile is a plain one, so nobody starts under a penalty.
  const start = deck.findIndex((c) => !isSpecial(c));
  const [first] = deck.splice(start, 1);
  return { hands, market: deck, pile: [first], turn: 0, events: [] };
}

export const top = (s: WhotState) => s.pile[s.pile.length - 1];

export function isSpecial(c: Card) {
  return [1, 2, 5, 8, 14, 20].includes(c.n);
}

export function canPlay(s: WhotState, c: Card) {
  if (c.shape === 'whot') return true;
  if (s.request) return c.shape === s.request;
  const t = top(s);
  return c.shape === t.shape || c.n === t.n;
}

const next = (s: WhotState, seat: number, step = 1) => (seat + step) % s.hands.length;

/** Take cards from the market, reshuffling the pile under the top card if it runs out. */
function draw(s: WhotState, seat: number, count: number, events: Event[]) {
  let { market, pile } = s;
  const hand = [...s.hands[seat]];
  let drawn = 0;
  for (let i = 0; i < count; i++) {
    if (!market.length && pile.length > 1) {
      market = pile.slice(0, -1).reverse();
      pile = pile.slice(-1);
      events.push({ kind: 'reshuffle' });
    }
    const card = market[0];
    if (!card) break;
    market = market.slice(1);
    hand.push(card);
    drawn++;
  }
  const hands = s.hands.map((h, i) => (i === seat ? hand : h));
  return { ...s, hands, market, pile, drawn };
}

/** Play a card. Returns the same state if the move isn't allowed. */
export function play(s: WhotState, seat: number, cardId: string, request?: Shape): WhotState {
  if (s.winner !== undefined || s.turn !== seat) return s;
  const card = s.hands[seat].find((c) => c.id === cardId);
  if (!card || !canPlay(s, card)) return s;

  const events: Event[] = [{ kind: 'play', seat, card, request: card.shape === 'whot' ? request ?? 'circle' : undefined }];
  let state: WhotState = {
    ...s,
    hands: s.hands.map((h, i) => (i === seat ? h.filter((c) => c.id !== cardId) : h)),
    pile: [...s.pile, card],
    request: card.shape === 'whot' ? request ?? 'circle' : undefined,
  };

  if (state.hands[seat].length === 0) return { ...state, winner: seat, events: [...s.events, ...events] };

  let turn = next(state, seat);
  if (card.n === 1) turn = seat;
  else if (card.n === 2 || card.n === 5) {
    const count = card.n === 2 ? 2 : 3;
    const r = draw(state, turn, count, events);
    state = r;
    events.push({ kind: 'market', seat: turn, count: r.drawn, reason: count === 2 ? 'pick2' : 'pick3' });
    turn = next(state, turn);
  } else if (card.n === 8) {
    events.push({ kind: 'skip', seat: turn });
    turn = next(state, turn);
  } else if (card.n === 14) {
    for (let i = 1; i < state.hands.length; i++) {
      const other = next(state, seat, i);
      const r = draw(state, other, 1, events);
      state = r;
    }
    events.push({ kind: 'market', seat, count: 1, reason: 'general' });
    turn = seat;
  }
  return { ...state, turn, events: [...s.events, ...events] };
}

/** Go to market: pick one and end the turn. */
export function goMarket(s: WhotState, seat: number): WhotState {
  if (s.winner !== undefined || s.turn !== seat) return s;
  const events: Event[] = [];
  const r = draw(s, seat, 1, events);
  events.push({ kind: 'market', seat, count: r.drawn });
  return { ...r, turn: next(s, seat), events: [...s.events, ...events] };
}

/**
 * The computer's move. Plays the card that keeps the most options open,
 * saves Whot cards for when nothing else fits, and turns nasty (pick two,
 * suspension) when the next player is close to finishing.
 */
export function botMove(s: WhotState, seat: number): { cardId?: string; request?: Shape } {
  const hand = s.hands[seat];
  const playable = hand.filter((c) => canPlay(s, c));
  if (!playable.length) return {};
  const nextCount = s.hands[next(s, seat)].length;
  const count = (shape: Shape) => hand.filter((c) => c.shape === shape).length;
  const score = (c: Card) => {
    if (c.shape === 'whot') return -10;
    let v = count(c.shape) * 2;
    if (nextCount <= 2 && (c.n === 2 || c.n === 5 || c.n === 8)) v += 20;
    if (c.n === 1 || c.n === 14) v += hand.length > 2 ? 6 : 0;
    return v;
  };
  const card = [...playable].sort((a, b) => score(b) - score(a))[0];
  const request = card.shape === 'whot' ? ([...shapes].sort((a, b) => count(b) - count(a))[0] ?? 'circle') : undefined;
  return { cardId: card.id, request };
}

export const shapeName: Record<Shape, string> = {
  circle: 'Circle',
  triangle: 'Triangle',
  cross: 'Cross',
  square: 'Square',
  star: 'Star',
  whot: 'Whot',
};
