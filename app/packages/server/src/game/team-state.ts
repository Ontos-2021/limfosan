import {
  cardId,
  otherTeam,
  seatIndex,
  tableOrder,
  teamActor,
  teamOf,
  type SeatId,
  type TeamCapacity,
  type TeamMatch,
  type TeamPlay,
} from '@limfosan/juego-truco';
import { StoredTeamGameSchema, StoredTeamResultSchema } from '@limfosan/shared';
import type { games } from '../db/index.js';
import { outdatedTable } from './runtime.js';

export interface TeamClock {
  kind: 'play' | 'respond';
  seat: SeatId;
  deadlineAt: number;
  /** null mientras corre la decisión. Un valor es el remanente congelado. */
  remainingMs: number | null;
}

export function loadTeamGame(
  row: typeof games.$inferSelect,
  capacity: TeamCapacity,
  status: 'playing' | 'finished',
) {
  const parsed = StoredTeamGameSchema.safeParse(row.state);
  if (
    row.rulesVersion !== 'eq1' ||
    !parsed.success ||
    parsed.data.capacity !== capacity
  )
    throw outdatedTable();
  const { clock, ...state }: TeamMatch & { clock: TeamClock | null } =
    parsed.data;
  const { hand, result, scores, previousHand, lastEvent } = state;
  const seats = tableOrder(capacity);
  const order = tableOrder(capacity, hand.mano);
  const lastA = order.slice(-2).find((seat) => teamOf(seat) === 'A');
  const lastB = order.slice(-2).find((seat) => teamOf(seat) === 'B');
  const ordered = (plays: TeamPlay[], leader: SeatId) => {
    const order = tableOrder(capacity, leader);
    return (
      seats.includes(leader) && plays.every((play, i) => play.seat === order[i])
    );
  };

  const storedResult =
    row.result === null ? null : StoredTeamResultSchema.safeParse(row.result);
  if (
    (status === 'finished') !== Boolean(result) ||
    (result &&
      (!storedResult?.success ||
        JSON.stringify(storedResult.data) !== JSON.stringify(result))) ||
    (!result && storedResult) ||
    (!result &&
      (!clock ||
        clock.seat !== teamActor(state) ||
        clock.kind !== (hand.pending ? 'respond' : 'play'))) ||
    (result && clock) ||
    (!result && (scores.A >= 30 || scores.B >= 30)) ||
    (result &&
      (result.scores.A !== scores.A ||
        result.scores.B !== scores.B ||
        hand.pending ||
        hand.suspendedTruco)) ||
    (result?.reason === 'puntos' &&
      (scores[result.winner] < 30 || scores[otherTeam(result.winner)] >= 30)) ||
    (result?.reason === 'abandono' &&
      (!seats.includes(result.bySeat) ||
        teamOf(result.bySeat) === result.winner ||
        scores.A >= 30 ||
        scores.B >= 30))
  )
    throw outdatedTable();

  if (
    !seats.includes(hand.mano) ||
    !seats.includes(hand.toPlay) ||
    !seats.includes(hand.leader) ||
    hand.pies.A !== lastA ||
    hand.pies.B !== lastB ||
    hand.hands.length !== capacity ||
    hand.initialHands.length !== capacity ||
    new Set(hand.initialHands.flat().map(cardId)).size !== capacity * 3 ||
    ('by' in lastEvent && !seats.includes(lastEvent.by)) ||
    ('seat' in lastEvent &&
      lastEvent.seat !== null &&
      !seats.includes(lastEvent.seat))
  )
    throw outdatedTable();

  const bids = [hand.pending, hand.suspendedTruco].filter(
    (bid) => bid !== null,
  );
  if (
    bids.some(
      (bid) =>
        !seats.includes(bid.by) ||
        bid.responder !== hand.pies[otherTeam(teamOf(bid.by))],
    ) ||
    (hand.suspendedTruco &&
      (hand.suspendedTruco.kind !== 'truco' ||
        !hand.pending ||
        !['envido', 'realEnvido', 'faltaEnvido'].includes(hand.pending.kind)))
  )
    throw outdatedTable();

  const validTricks = (tricks: TeamMatch['hand']['tricks']) =>
    tricks.every(
      (trick) =>
        trick.plays.length === capacity &&
        ordered(trick.plays, trick.leader) &&
        seats.includes(trick.nextLeader),
    );
  if (
    !validTricks(hand.tricks) ||
    !ordered(hand.plays, hand.leader) ||
    (!result &&
      (hand.leader !== (hand.tricks.at(-1)?.nextLeader ?? hand.mano) ||
        hand.toPlay !==
          tableOrder(capacity, hand.leader)[hand.plays.length])) ||
    (previousHand &&
      (!validTricks(previousHand.tricks) ||
        !ordered(previousHand.plays, previousHand.leader)))
  )
    throw outdatedTable();

  const exposed = [...hand.tricks.flatMap(({ plays }) => plays), ...hand.plays];
  for (const seat of seats) {
    const index = seatIndex(seat);
    const original = hand.initialHands[index].map(cardId);
    const used = [
      ...hand.hands[index],
      ...exposed.filter((play) => play.seat === seat).map(({ card }) => card),
    ].map(cardId);
    if (
      new Set(used).size !== 3 ||
      used.length !== 3 ||
      used.some((id) => !original.includes(id))
    )
      throw outdatedTable();
  }
  return { state, clock };
}
