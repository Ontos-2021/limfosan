import {
  applyTeamAction,
  buildDeck,
  cardId,
  createTeamMatch,
  forfeitTeamMatch,
  legalTeamActions,
  mulberry32,
  seatIndex,
  tableOrder,
  teamActor,
  teamOf,
  type TeamMatch,
} from '@limfosan/juego-truco';
import { describe, expect, it } from 'vitest';
import type { games } from '../src/db/index.js';
import { loadTeamGame, type TeamClock } from '../src/game/team-state.js';
import { buildTeamSnapshot } from '../src/game/views.js';

function stored(match: TeamMatch, version: number): typeof games.$inferSelect {
  const clock: TeamClock | null = match.result
    ? null
    : {
        kind: match.hand.pending ? 'respond' : 'play',
        seat: teamActor(match),
        deadlineAt: 1924992000000,
        remainingMs: null,
      };
  const copy = (data: unknown) => JSON.parse(JSON.stringify(data)) as unknown;
  return {
    tableId: 'mesa-sintetica',
    rulesVersion: 'eq1',
    seed: 0,
    version,
    result: copy(match.result),
    state: copy({ ...match, clock }),
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
}

describe('persistencia y proyección puras de equipos', () => {
  it.each([4, 6] as const)(
    'valida transiciones serializadas de %i y proyecta solo cartas autorizadas',
    (capacity) => {
      const random = mulberry32(capacity);
      const shuffle = () => {
        const deck = buildDeck();
        for (let i = deck.length - 1; i > 0; i--) {
          const j = Math.floor(random() * (i + 1));
          [deck[i], deck[j]] = [deck[j], deck[i]];
        }
        return deck;
      };
      const order = tableOrder(capacity);
      for (let match = 0; match < 20; match++) {
        let original = createTeamMatch(capacity, shuffle());
        for (let seq = 0; seq < 500; seq++) {
          const status = original.result ? 'finished' : 'playing';
          const persisted = stored(original, seq);
          const { state, clock } = loadTeamGame(persisted, capacity, status);
          expect(state).toEqual(original);
          const seats = order.map((seat) => ({
            seat,
            name: `Jugador ${seat}`,
            side: teamOf(seat),
            online: true,
            count: state.hand.hands[seatIndex(seat)].length,
            reservedUntil: null,
          }));
          for (const mine of order) {
            const view = buildTeamSnapshot(
              {
                seats,
                seq,
                state,
                revision: seq,
                table: { code: 'ABC123', status, capacity, reserved: false },
                timers: clock && { ...clock, grace: false },
                rematch: { votes: [], newCode: null, paused: false },
              },
              mine,
            );
            expect(view.hand?.myCards).toEqual(
              state.hand.hands[seatIndex(mine)],
            );
            const expected = new Set(
              [
                ...state.hand.hands[seatIndex(mine)],
                ...state.hand.tricks.flatMap(({ plays }) =>
                  plays.map(({ card }) => card),
                ),
                ...state.hand.plays.map(({ card }) => card),
              ].map(cardId),
            );
            const { previous, ...hand } = view.hand!;
            expect(previous).toEqual(state.previousHand);
            for (const encoded of JSON.stringify({ ...view, hand }).matchAll(
              /"card":"([^"]+)"|"suit":"([^"]+)","rank":(\d+)/g,
            )) {
              expect(
                expected.has(
                  encoded[1] ?? `${encoded[3]}-${encoded[2].slice(0, -1)}`,
                ),
              ).toBe(true);
            }
            expect(JSON.stringify(view)).not.toMatch(
              /"initialHands"|"seed"|"hands"|"suspendedTruco"|"remainingMs"/,
            );
            if (state.result || clock?.seat !== mine) {
              expect(view.allowed).toEqual([]);
              expect(view.mazo).toBeNull();
              expect(view.response).toBeNull();
            }
          }
          if (state.result) break;
          const actor = teamActor(state);
          const actions = legalTeamActions(state, actor);
          original = applyTeamAction(
            state,
            actor,
            actions[Math.floor(random() * actions.length)],
            shuffle,
          );
          if (seq === 15 && match % 2 && !original.result)
            original = forfeitTeamMatch(original, actor, 'gracia');
        }
        expect(original.result).not.toBeNull();
      }
    },
    15000,
  );

  it('rechaza estados ajenos a su capacidad, cartas duplicadas y relojes ajenos al actor', () => {
    const game = createTeamMatch(6, buildDeck());
    expect(() => loadTeamGame(stored(game, 0), 4, 'playing')).toThrow(
      /versión/,
    );
    const damaged = stored(game, 0);
    expect(() =>
      loadTeamGame({ ...damaged, rulesVersion: 'eq99' }, 6, 'playing'),
    ).toThrow(/versión/);
    expect(() =>
      loadTeamGame(
        {
          ...damaged,
          state: {
            ...(damaged.state as object),
            clock: {
              kind: 'play',
              seat: 'p3',
              deadlineAt: 1924992000000,
              remainingMs: null,
            },
          },
        },
        6,
        'playing',
      ),
    ).toThrow(/versión/);
    game.hand.hands[0][1] = game.hand.hands[0][0];
    expect(() => loadTeamGame(stored(game, 0), 6, 'playing')).toThrow(
      /versión/,
    );
  });

  it.each([4, 6] as const)(
    'rechaza un turno fuera del orden de la baza en %i incluso si el reloj coincide',
    (capacity) => {
      const deck = buildDeck();
      const opening = createTeamMatch(capacity, deck, 'p3');
      const afterPlay = applyTeamAction(
        opening,
        'p3',
        { type: 'play', card: cardId(opening.hand.hands[3][0]) },
        () => deck,
      );
      const withBid = applyTeamAction(
        afterPlay,
        afterPlay.hand.toPlay,
        { type: 'truco' },
        () => deck,
      );
      for (const [version, game] of [opening, afterPlay, withBid].entries()) {
        expect(
          loadTeamGame(stored(game, version), capacity, 'playing').state,
        ).toEqual(game);
        const wrong = {
          ...game,
          hand: { ...game.hand, toPlay: 'p2' as const },
        };
        expect(() =>
          loadTeamGame(stored(wrong, version), capacity, 'playing'),
        ).toThrow(/versión/);
      }
    },
  );
});
