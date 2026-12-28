import { buildDeck, type Card } from './cards.js';
import {
  cardId,
  cardWeight,
  envidoValue,
  EngineError,
  TRUCO_WORTH,
  type Action,
  type PendingKind,
  type TrucoLevel,
} from './engine.js';

export const TEAM_RULES_VERSION = 'eq1';
export const SEAT_IDS = ['p0', 'p1', 'p2', 'p3', 'p4', 'p5'] as const;
export type SeatId = (typeof SEAT_IDS)[number];
export type Team = 'A' | 'B';
export type TeamCapacity = 4 | 6;
export type TeamScores = Record<Team, number>;
export type TeamAction =
  | Exclude<Action, { type: 'mazo' }>
  | { type: 'mazo'; confirmed: true }
  | { type: 'quieroRetruco' }
  | { type: 'quieroValeCuatro' };

export const seatIndex = (seat: SeatId): number => SEAT_IDS.indexOf(seat);
export const teamOf = (seat: SeatId): Team =>
  seatIndex(seat) % 2 === 0 ? 'A' : 'B';
export const otherTeam = (side: Team): Team => (side === 'A' ? 'B' : 'A');

export function tableOrder(
  capacity: 2 | TeamCapacity,
  from: SeatId = 'p0',
): SeatId[] {
  const index = seatIndex(from);
  return Array.from(
    { length: capacity },
    (_, i) => SEAT_IDS[(index + i) % capacity],
  );
}

export function seatLabel(seat: SeatId): string {
  return teamOf(seat) + (Math.floor(seatIndex(seat) / 2) + 1);
}

const TRUCO = ['truco', 'retruco', 'valeCuatro'] as const;
type EnvidoRaise = 'envido' | 'realEnvido';
type EnvidoBid = EnvidoRaise | 'faltaEnvido';
const ENVIDO_POINTS: Record<EnvidoRaise, number> = { envido: 2, realEnvido: 3 };
const envidoBids = [
  { type: 'envido' },
  { type: 'realEnvido' },
  { type: 'faltaEnvido' },
] as const;
const yesNo = [{ type: 'quiero' }, { type: 'noQuiero' }] as const;
const mazo = { type: 'mazo', confirmed: true } as const;

export interface TeamBid {
  kind: PendingKind;
  by: SeatId;
  responder: SeatId;
}

export interface TeamPlay {
  seat: SeatId;
  card: Card;
}

export interface TeamTrick {
  leader: SeatId;
  plays: TeamPlay[];
  winner: Team | 'parda';
  nextLeader: SeatId;
}

export interface TeamHandSummary {
  number: number;
  leader: SeatId;
  tricks: TeamTrick[];
  plays: TeamPlay[];
  winner: Team;
  points: number;
}

export type ForfeitCause = 'salida' | 'gracia' | 'reconexiones';

export type TeamResult =
  | { winner: Team; scores: TeamScores; reason: 'puntos'; bySeat: null }
  | {
      winner: Team;
      scores: TeamScores;
      reason: 'abandono';
      bySeat: SeatId;
      cause: ForfeitCause;
    };

export type TeamEvent =
  | { kind: 'deal' }
  | { kind: 'play'; by: SeatId }
  | { kind: 'bid'; by: SeatId; bid: PendingKind }
  | { kind: 'response'; by: SeatId }
  | {
      kind: 'envido';
      winner: Team;
      seat: SeatId | null;
      value: number | null;
      points: number;
    }
  | {
      kind: 'handEnd';
      by: SeatId;
      reason: 'cartas' | 'noQuiero' | 'mazo';
      winner: Team;
      points: number;
    }
  | { kind: 'forfeit'; by: SeatId };

export interface TeamHand {
  number: number;
  mano: SeatId;
  pies: Record<Team, SeatId>;
  leader: SeatId;
  toPlay: SeatId;
  /** Cada índice corresponde al asiento con ese número. */
  hands: Card[][];
  initialHands: Card[][];
  plays: TeamPlay[];
  tricks: TeamTrick[];
  trucoLevel: TrucoLevel;
  lastAccepter: Team | null;
  pending: TeamBid | null;
  suspendedTruco: TeamBid | null;
  envidoChain: EnvidoRaise[];
  envidoResolved: boolean;
}

export interface TeamMatch {
  rulesVersion: typeof TEAM_RULES_VERSION;
  capacity: TeamCapacity;
  target: 30;
  scores: TeamScores;
  hand: TeamHand;
  previousHand: TeamHandSummary | null;
  result: TeamResult | null;
  lastEvent: TeamEvent;
}

const validCards = new Set(buildDeck().map(cardId));

function dealHand(
  capacity: TeamCapacity,
  deck: readonly Card[],
  mano: SeatId,
  number: number,
): TeamHand {
  const dealt = deck.slice(0, capacity * 3);
  if (
    dealt.length !== capacity * 3 ||
    new Set(dealt.map(cardId)).size !== dealt.length ||
    dealt.some((card) => !validCards.has(cardId(card))) ||
    !tableOrder(capacity).includes(mano)
  ) {
    throw new EngineError('INVALID_DEAL', 'El reparto no es válido.');
  }
  const order = tableOrder(capacity, mano);
  const initialHands: Card[][] = Array.from({ length: capacity }, () => []);
  dealt.forEach((card, index) =>
    initialHands[seatIndex(order[index % capacity])].push({ ...card }),
  );
  const last = order[capacity - 1];
  const beforeLast = order[capacity - 2];
  return {
    number,
    mano,
    leader: mano,
    toPlay: mano,
    pies:
      teamOf(last) === 'A'
        ? { A: last, B: beforeLast }
        : { A: beforeLast, B: last },
    hands: initialHands.map((cards) => [...cards]),
    initialHands,
    plays: [],
    tricks: [],
    trucoLevel: 0,
    lastAccepter: null,
    pending: null,
    suspendedTruco: null,
    envidoChain: [],
    envidoResolved: false,
  };
}

export function createTeamMatch(
  capacity: TeamCapacity,
  deck: readonly Card[],
  mano: SeatId = 'p0',
): TeamMatch {
  return {
    rulesVersion: TEAM_RULES_VERSION,
    capacity,
    target: 30,
    scores: { A: 0, B: 0 },
    hand: dealHand(capacity, deck, mano, 1),
    previousHand: null,
    result: null,
    lastEvent: { kind: 'deal' },
  };
}

export function teamActor(state: TeamMatch): SeatId {
  return state.hand.pending?.responder ?? state.hand.toPlay;
}

function trucoLevel(kind: PendingKind): TrucoLevel {
  switch (kind) {
    case 'truco':
      return 1;
    case 'retruco':
      return 2;
    case 'valeCuatro':
      return 3;
    default:
      return 0;
  }
}

function envidoRaises(hand: TeamHand, kind: EnvidoBid): TeamAction[] {
  if (kind === 'faltaEnvido') return [];
  const raises: TeamAction[] = [];
  if (kind === 'envido' && !hand.envidoChain.includes('envido'))
    raises.push({ type: 'envido' });
  if (kind !== 'realEnvido' || !hand.envidoChain.includes('realEnvido'))
    raises.push({ type: 'realEnvido' });
  return [...raises, { type: 'faltaEnvido' }];
}

export function legalTeamActions(state: TeamMatch, seat: SeatId): TeamAction[] {
  if (state.result || teamActor(state) !== seat) return [];
  const { hand } = state;
  const envidoOpen = !hand.envidoResolved && hand.tricks.length === 0;
  if (hand.pending) {
    const kind = hand.pending.kind;
    if (kind === 'envido' || kind === 'realEnvido' || kind === 'faltaEnvido') {
      return [...yesNo, ...envidoRaises(hand, kind)];
    }
    const actions: TeamAction[] = [...yesNo, mazo];
    if (kind === 'truco') {
      actions.push({ type: 'quieroRetruco' });
      if (envidoOpen) actions.push(...envidoBids);
    }
    if (kind === 'retruco') actions.push({ type: 'quieroValeCuatro' });
    return actions;
  }
  const actions: TeamAction[] = hand.hands[seatIndex(seat)].map((card) => ({
    type: 'play',
    card: cardId(card),
  }));
  if (
    hand.trucoLevel !== 3 &&
    (hand.trucoLevel === 0 || hand.lastAccepter === teamOf(seat))
  ) {
    actions.push({ type: TRUCO[hand.trucoLevel] });
  }
  if (envidoOpen && hand.hands[seatIndex(seat)].length === 3)
    actions.push(...envidoBids);
  return [...actions, mazo];
}

export function teamMazoPreview(
  state: TeamMatch,
  seat: SeatId,
): { points: number; to: Team } | null {
  if (!legalTeamActions(state, seat).some(({ type }) => type === 'mazo'))
    return null;
  return {
    points: TRUCO_WORTH[state.hand.trucoLevel],
    to: otherTeam(teamOf(seat)),
  };
}

export function minimumTeamCard(state: TeamMatch, seat: SeatId): Card {
  return [...state.hand.hands[seatIndex(seat)]].sort(
    (a, b) => cardWeight(a) - cardWeight(b) || a.rank - b.rank,
  )[0];
}

function award(state: TeamMatch, side: Team, points: number): void {
  state.scores[side] += points;
  if (state.scores[side] >= state.target) {
    state.result = {
      winner: side,
      scores: { ...state.scores },
      reason: 'puntos',
      bySeat: null,
    };
    state.hand.pending = null;
    state.hand.suspendedTruco = null;
  }
}

function finishHand(
  state: TeamMatch,
  winner: Team,
  by: SeatId,
  reason: 'cartas' | 'noQuiero' | 'mazo',
  nextDeck: () => readonly Card[],
): void {
  const { hand } = state;
  const points = TRUCO_WORTH[hand.trucoLevel];
  state.previousHand = {
    number: hand.number,
    leader: hand.leader,
    tricks: hand.tricks,
    plays: hand.plays,
    winner,
    points,
  };
  state.lastEvent = { kind: 'handEnd', by, reason, winner, points };
  award(state, winner, points);
  if (!state.result) {
    const [, next] = tableOrder(state.capacity, hand.mano);
    state.hand = dealHand(state.capacity, nextDeck(), next, hand.number + 1);
  }
}

function resolveTrick(leader: SeatId, plays: TeamPlay[]): TeamTrick {
  const top = Math.max(...plays.map(({ card }) => cardWeight(card)));
  const maxima = plays.filter(({ card }) => cardWeight(card) === top);
  const side = teamOf(maxima[0].seat);
  if (maxima.some(({ seat }) => teamOf(seat) !== side)) {
    return { leader, plays, winner: 'parda', nextLeader: leader };
  }
  return { leader, plays, winner: side, nextLeader: maxima[0].seat };
}

function handWinner(hand: TeamHand): Team | null {
  const winners = hand.tricks.map(({ winner }) => winner);
  if (winners.length === 2) {
    const [first, second] = winners;
    if (first === second) return first === 'parda' ? null : first;
    if (first === 'parda') return second as Team;
    if (second === 'parda') return first;
  }
  if (winners.length === 3) {
    const [first, , third] = winners;
    if (third !== 'parda') return third;
    return first === 'parda' ? teamOf(hand.mano) : first;
  }
  return null;
}

function showEnvido(state: TeamMatch): { seat: SeatId; value: number } {
  const order = tableOrder(state.capacity, state.hand.mano);
  const values = state.hand.initialHands.map(envidoValue);
  const value = Math.max(...values);
  return {
    seat: order.find((seat) => values[seatIndex(seat)] === value)!,
    value,
  };
}

function announce(state: TeamMatch, kind: PendingKind, by: SeatId): void {
  state.hand.pending = {
    kind,
    by,
    responder: state.hand.pies[otherTeam(teamOf(by))],
  };
  state.lastEvent = { kind: 'bid', bid: kind, by };
}

function envidoStakes(
  state: TeamMatch,
  kind: EnvidoBid,
): { accept: number; reject: number } {
  const prior = state.hand.envidoChain.reduce(
    (total, item) => total + ENVIDO_POINTS[item],
    0,
  );
  return {
    accept:
      kind === 'faltaEnvido'
        ? state.target - Math.max(state.scores.A, state.scores.B)
        : prior + ENVIDO_POINTS[kind],
    reject: Math.max(1, prior),
  };
}

export function teamResponsePreview(
  state: TeamMatch,
  seat: SeatId,
): { accept: number; reject: number } | null {
  const bid = state.hand.pending;
  if (state.result || !bid || bid.responder !== seat) return null;
  if (
    bid.kind === 'envido' ||
    bid.kind === 'realEnvido' ||
    bid.kind === 'faltaEnvido'
  )
    return envidoStakes(state, bid.kind);
  return {
    accept: TRUCO_WORTH[trucoLevel(bid.kind)],
    reject: TRUCO_WORTH[state.hand.trucoLevel],
  };
}

function resolveEnvido(state: TeamMatch, bid: TeamBid, accepts: boolean): void {
  const { hand } = state;
  const stake = envidoStakes(state, bid.kind as EnvidoBid);
  let winner = teamOf(bid.by);
  let seat: SeatId | null = null;
  let value: number | null = null;
  let points = stake.reject;
  if (accepts) {
    ({ seat, value } = showEnvido(state));
    winner = teamOf(seat);
    points = stake.accept;
  }
  hand.envidoResolved = true;
  hand.pending = hand.suspendedTruco;
  hand.suspendedTruco = null;
  state.lastEvent = { kind: 'envido', seat, value, winner, points };
  award(state, winner, points);
}

function playCard(
  state: TeamMatch,
  seat: SeatId,
  id: string,
  nextDeck: () => readonly Card[],
): void {
  const { hand } = state;
  const cards = hand.hands[seatIndex(seat)];
  const [card] = cards.splice(
    cards.findIndex((c) => cardId(c) === id),
    1,
  );
  hand.plays.push({ seat, card });
  state.lastEvent = { kind: 'play', by: seat };
  if (hand.plays.length < state.capacity) {
    [, hand.toPlay] = tableOrder(state.capacity, seat);
    return;
  }
  const trick = resolveTrick(hand.leader, hand.plays);
  hand.tricks.push(trick);
  hand.plays = [];
  const winner = handWinner(hand);
  if (winner) {
    finishHand(state, winner, seat, 'cartas', nextDeck);
  } else {
    hand.leader = trick.nextLeader;
    hand.toPlay = trick.nextLeader;
  }
}

/** Las cartas de la mano siguiente se piden únicamente si corresponde repartir. */
export function applyTeamAction(
  previous: TeamMatch,
  seat: SeatId,
  action: TeamAction,
  nextDeck: () => readonly Card[],
): TeamMatch {
  if (
    !legalTeamActions(previous, seat).some(
      (legal) =>
        legal.type === action.type &&
        (legal.type !== 'play' ||
          (action.type === 'play' && legal.card === action.card)) &&
        (action.type !== 'mazo' || action.confirmed === true),
    )
  ) {
    throw new EngineError('ILLEGAL_ACTION', 'Esa acción no está habilitada.');
  }
  const state = structuredClone(previous);
  const { hand } = state;
  const pending = hand.pending;
  switch (action.type) {
    case 'play':
      playCard(state, seat, action.card, nextDeck);
      break;
    case 'mazo':
      finishHand(
        state,
        otherTeam(teamOf(seat)),
        seat,
        pending ? 'noQuiero' : 'mazo',
        nextDeck,
      );
      break;
    case 'truco':
    case 'retruco':
    case 'valeCuatro':
      announce(state, action.type, seat);
      break;
    case 'envido':
    case 'realEnvido':
    case 'faltaEnvido':
      if (pending?.kind === 'truco') hand.suspendedTruco = pending;
      if (pending?.kind === 'envido' || pending?.kind === 'realEnvido')
        hand.envidoChain.push(pending.kind);
      announce(state, action.type, seat);
      break;
    case 'noQuiero':
    case 'quiero':
    case 'quieroRetruco':
    case 'quieroValeCuatro': {
      if (!pending)
        throw new EngineError('ILLEGAL_ACTION', 'No hay canto pendiente.');
      const level = trucoLevel(pending.kind);
      if (!level) {
        resolveEnvido(state, pending, action.type === 'quiero');
      } else if (action.type === 'noQuiero') {
        finishHand(state, teamOf(pending.by), seat, 'noQuiero', nextDeck);
      } else {
        hand.trucoLevel = level;
        hand.lastAccepter = teamOf(seat);
        hand.pending = null;
        state.lastEvent = { kind: 'response', by: seat };
        if (action.type === 'quieroRetruco') announce(state, 'retruco', seat);
        if (action.type === 'quieroValeCuatro')
          announce(state, 'valeCuatro', seat);
      }
      break;
    }
  }
  return state;
}

export function forfeitTeamMatch(
  state: TeamMatch,
  seat: SeatId,
  cause: ForfeitCause,
): TeamMatch {
  if (state.result)
    throw new EngineError('ILLEGAL_ACTION', 'La partida ya terminó.');
  if (!tableOrder(state.capacity).includes(seat))
    throw new EngineError(
      'ILLEGAL_ACTION',
      'Ese asiento no pertenece a la mesa.',
    );
  return {
    ...state,
    hand: { ...state.hand, pending: null, suspendedTruco: null },
    result: {
      reason: 'abandono',
      bySeat: seat,
      winner: otherTeam(teamOf(seat)),
      scores: { ...state.scores },
      cause,
    },
    lastEvent: { kind: 'forfeit', by: seat },
  };
}
