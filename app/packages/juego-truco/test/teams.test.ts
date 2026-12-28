import { describe, expect, it } from 'vitest';
import {
  applyTeamAction,
  buildDeck,
  cardId,
  createTeamMatch,
  legalTeamActions,
  teamActor,
  tableOrder,
  teamMazoPreview,
  teamResponsePreview,
  mulberry32,
  seatIndex,
  teamOf,
  type TeamAction,
  type TeamMatch,
  type TeamCapacity,
  type SeatId,
} from '../src/index.js';

const deck = buildDeck();
const deal = () => deck;
const move = (state: TeamMatch, action: TeamAction, seat = teamActor(state)) =>
  applyTeamAction(state, seat, action, deal);

describe('mesa por equipos', () => {
  it.each([4, 6] as const)(
    'reparte y rota todos los asientos de %i',
    (capacity) => {
      let state = createTeamMatch(capacity, deck);
      for (const seat of tableOrder(capacity)) {
        expect(state.hand.mano).toBe(seat);
        expect(state.hand.hands).toHaveLength(capacity);
        expect(new Set(state.hand.hands.flat().map(cardId)).size).toBe(
          capacity * 3,
        );
        expect(state.hand.hands.flat().length).toBe(capacity * 3);
        state = move(state, { type: 'mazo', confirmed: true });
      }
      expect(state.hand.mano).toBe('p0');
    },
  );

  it('solo permite responder al pie y preserva el turno tras recantar', () => {
    const start = createTeamMatch(6, deck, 'p2');
    const truco = move(start, { type: 'truco' });
    expect(teamActor(truco)).toBe('p1');
    expect(legalTeamActions(truco, 'p3')).toEqual([]);
    expect(() => move(truco, { type: 'quiero' }, 'p3')).toThrow();
    const retruco = move(truco, { type: 'quieroRetruco' });
    expect(teamActor(retruco)).toBe('p0');
    const vale = move(retruco, { type: 'quieroValeCuatro' });
    expect(teamActor(vale)).toBe('p1');
    expect(legalTeamActions(vale, 'p1').map(({ type }) => type)).toEqual([
      'quiero',
      'noQuiero',
      'mazo',
    ]);
    const accepted = move(vale, { type: 'quiero' });
    expect(teamActor(accepted)).toBe('p2');
    expect(teamMazoPreview(accepted, 'p2')).toEqual({ points: 4, to: 'B' });
    expect(move(accepted, { type: 'mazo', confirmed: true }).scores.B).toBe(4);
    expect(start.scores).toEqual({ A: 0, B: 0 });
  });

  it('rechazar una subida de envido puede cerrar sin pagar el truco', () => {
    const start = createTeamMatch(4, deck);
    start.scores.B = 29;
    const truco = move(start, { type: 'truco' });
    const envido = move(truco, { type: 'envido' });
    const real = move(envido, { type: 'realEnvido' }, 'p2');
    expect(move(real, { type: 'noQuiero' }).hand.pending?.kind).toBe('truco');
    const extra = move(real, { type: 'realEnvido' }, 'p3');
    const over = move(extra, { type: 'noQuiero' }, 'p2');
    expect(over.scores).toEqual({ A: 0, B: 34 });
    expect(over.result?.winner).toBe('B');
    expect(over.hand.pending).toBeNull();
  });
});

function cardsFor(hands: string[][], mano: SeatId = 'p0') {
  const order = tableOrder(hands.length === 4 ? 4 : 6, mano);
  return [0, 1, 2].flatMap((round) =>
    order.map((seat) =>
      deck.find((card) => cardId(card) === hands[seatIndex(seat)][round])!,
    ),
  );
}

type Winner = 'A' | 'B' | 'parda';

function fixedTricks(capacity: TeamCapacity, winners: Winner[]) {
  const fillers = deck.filter(({ rank }) =>
    [4, 5, 6, 10, 11, 12].includes(rank),
  );
  const peaks = [
    ['3-oro', '3-copa', '3-basto'],
    ['2-oro', '2-copa', '2-basto'],
    ['1-oro', '1-copa'],
  ];
  const hands = Array.from({ length: capacity }, () => [] as string[]);
  for (let trick = 0; trick < 3; trick++) {
    const peak = peaks[trick];
    const winner = winners[trick];
    for (let seat = 0; seat < capacity; seat++) {
      const top =
        seat === 0 && winner !== 'B'
          ? peak[0]
          : seat === 1 && winner !== 'A'
            ? peak[1]
            : seat === 2 && winner !== 'B' && trick === 0
              ? peak[2]
              : undefined;
      hands[seat].push(top ?? cardId(fillers.shift()!));
    }
  }
  return hands;
}

for (const capacity of [4, 6] as const) {
  describe(`bazas de ${capacity}`, () => {
    it.each<[Winner[], Winner]>([
      [['A', 'A'], 'A'],
      [['A', 'parda'], 'A'],
      [['parda', 'B'], 'B'],
      [['A', 'B', 'B'], 'B'],
      [['A', 'B', 'parda'], 'A'],
      [['parda', 'parda', 'B'], 'B'],
      [['parda', 'parda', 'parda'], 'A'],
    ])('resuelve %j como %s', (winners, handWinner) => {
      const fixed = fixedTricks(capacity, winners);
      let game = createTeamMatch(capacity, cardsFor(fixed));
      for (let trick = 0; trick < winners.length; trick++) {
        const leader = teamActor(game);
        const order = tableOrder(capacity, leader);
        for (const seat of order) {
          expect(teamActor(game)).toBe(seat);
          for (const other of order.filter((other) => other !== seat))
            expect(legalTeamActions(game, other)).toEqual([]);
          game = move(game, {
            type: 'play',
            card: fixed[seatIndex(seat)][trick],
          });
          if (seat !== order.at(-1))
            expect(game.hand.tricks).toHaveLength(trick);
        }
        const summary =
          game.hand.number > 1 ? game.previousHand?.tricks : game.hand.tricks;
        expect(summary?.at(-1)?.winner).toBe(winners[trick]);
        if (winners[trick] === 'parda')
          expect(summary?.at(-1)?.nextLeader).toBe(leader);
        if (trick === 0 && winners[0] === 'A')
          expect(summary?.[0].nextLeader).toBe('p0');
      }
      expect(game.previousHand?.winner).toBe(handWinner);
      expect(game.scores[handWinner as 'A' | 'B']).toBe(1);
      expect(game.hand.mano).toBe('p1');
    });

    it('termina 200 partidas reproducibles con cantos y todas las acciones legales', () => {
      for (let seed = 1; seed <= 200; seed++) {
        const rand = mulberry32(seed);
        const shuffle = () => {
          const shuffled = [...deck];
          for (let i = shuffled.length - 1; i > 0; i--) {
            const j = Math.floor(rand() * (i + 1));
            [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
          }
          return shuffled;
        };
        let game = createTeamMatch(capacity, shuffle());
        for (let guard = 0; !game.result; guard++) {
          if (guard > 1100)
            throw new Error(`partida bloqueada con semilla ${seed}`);
          const actor = teamActor(game);
          const legal = legalTeamActions(game, actor);
          expect(legal.length).toBeGreaterThan(0);
          game = applyTeamAction(
            game,
            actor,
            legal[Math.floor(rand() * legal.length)],
            shuffle,
          );
          expect(game.hand.tricks.length).toBeLessThanOrEqual(3);
        }
        expect(game.scores[game.result.winner]).toBeGreaterThanOrEqual(30);
      }
    }, 15000);
  });
}

describe('cantos de equipos', () => {
  it.each([1, 2, 3])(
    'rechazo de truco en nivel %i paga el tramo previo',
    (points) => {
      let game = move(createTeamMatch(6, deck), { type: 'truco' });
      if (points >= 2) game = move(game, { type: 'quieroRetruco' });
      if (points === 3) game = move(game, { type: 'quieroValeCuatro' });
      const pie = teamActor(game);
      expect(teamResponsePreview(game, pie)).toEqual({
        accept: points + 1,
        reject: points,
      });
      const to = teamOf(game.hand.pending!.by);
      expect(teamMazoPreview(game, pie)).toEqual({ points, to });
      expect(move(game, { type: 'noQuiero' })).toEqual(
        move(game, { type: 'mazo', confirmed: true }),
      );
      expect(move(game, { type: 'noQuiero' }).scores[to]).toBe(points);
    },
  );

  it('acepta y recanta solo en turno del equipo habilitado', () => {
    let game = createTeamMatch(4, deck);
    game = move(move(game, { type: 'truco' }), { type: 'quiero' });
    expect(teamMazoPreview(game, 'p0')).toEqual({ points: 2, to: 'B' });
    expect(() => move(game, { type: 'retruco' })).toThrow();
    expect(() => move(game, { type: 'retruco' }, 'p1')).toThrow();
    game = move(game, { type: 'play', card: cardId(game.hand.hands[0][0]) });
    game = move(game, { type: 'retruco' });
    expect(teamActor(game)).toBe('p2');
    game = move(game, { type: 'quiero' });
    expect(teamMazoPreview(game, 'p1')).toEqual({ points: 3, to: 'A' });
    expect(move(game, { type: 'mazo', confirmed: true }).scores.A).toBe(3);
  });

  it('usa máximos individuales y desempata desde p4, incluidas tres del mismo palo', () => {
    const fixed = [
      ['6-oro', '5-oro', '4-oro'],
      ['7-copa', '4-espada', '5-basto'],
      ['7-oro', '2-copa', '12-basto'],
      ['10-copa', '3-basto', '1-oro'],
      ['4-copa', '5-espada', '2-basto'],
      ['7-basto', '4-basto', '11-espada'],
    ];
    // p0 y p5 empatan en 31. Mezclar 6 y 7 de oros entre compañeros de A daría 33.
    const game = createTeamMatch(6, cardsFor(fixed, 'p4'), 'p4');
    game.scores.A = 24;
    game.scores.B = 18;
    const lack = move(game, { type: 'faltaEnvido' });
    expect(teamResponsePreview(lack, teamActor(lack))).toEqual({
      accept: 6,
      reject: 1,
    });
    const result = move(lack, { type: 'quiero' });
    expect(result.scores).toEqual({ A: 24, B: 24 });
    expect(result.lastEvent).toEqual({
      kind: 'envido',
      winner: 'B',
      seat: 'p5',
      value: 31,
      points: 6,
    });
    expect(teamActor(result)).toBe('p4');
  });

  it('acepta dos envidos y dos reales y suspende solo truco inicial, aun si el pie tiró', () => {
    let game = createTeamMatch(6, deck, 'p2');
    for (const seat of ['p2', 'p3', 'p4', 'p5', 'p0'] as const) {
      game = move(game, {
        type: 'play',
        card: cardId(game.hand.hands[seatIndex(seat)][0]),
      });
    }
    game = move(game, { type: 'truco' }, 'p1');
    expect(teamActor(game)).toBe('p0');
    game = move(game, { type: 'envido' });
    expect(game.hand.suspendedTruco?.by).toBe('p1');
    expect(() => move(game, { type: 'mazo', confirmed: true })).toThrow();
    game = move(game, { type: 'envido' });
    expect(hasAction(game, 'envido')).toBe(false);
    game = move(game, { type: 'realEnvido' });
    expect(hasAction(game, 'envido')).toBe(false);
    game = move(game, { type: 'realEnvido' });
    expect(hasAction(game, 'realEnvido')).toBe(false);
    expect(teamResponsePreview(game, teamActor(game))).toEqual({
      accept: 10,
      reject: 7,
    });
    const accepted = move(game, { type: 'quiero' });
    expect(accepted.scores.A + accepted.scores.B).toBe(10);
    expect(accepted.hand.pending).toEqual({
      kind: 'truco',
      by: 'p1',
      responder: 'p0',
    });
    const retruco = move(accepted, { type: 'quieroRetruco' });
    expect(hasAction(retruco, 'envido')).toBe(false);
    expect(move(retruco, { type: 'quiero' }).hand.toPlay).toBe('p1');
    const lack = move(game, { type: 'faltaEnvido' });
    expect(legalTeamActions(lack, teamActor(lack))).toEqual([
      { type: 'quiero' },
      { type: 'noQuiero' },
    ]);
  });
});

function hasAction(game: TeamMatch, type: TeamAction['type']) {
  return legalTeamActions(game, teamActor(game)).some(
    (action) => action.type === type,
  );
}
