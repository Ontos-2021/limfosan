// Formato interno de Postgres. La proyección pública se construye en el servidor.
import { RANKS, SEAT_IDS, SUITS } from '@limfosan/juego-truco';
import { z } from 'zod';
import { TeamCapacitySchema, TeamSchema } from './contracts.js';

const seat = z.enum(SEAT_IDS);
const scores = z.object({
  A: z.number().int().nonnegative(),
  B: z.number().int().nonnegative(),
});
const cards = z.object({
  suit: z.enum(SUITS),
  rank: z.custom<(typeof RANKS)[number]>((rank) =>
    RANKS.some((value) => value === rank),
  ),
});
const level = z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]);
const bidKind = z.enum([
  'truco',
  'retruco',
  'valeCuatro',
  'envido',
  'realEnvido',
  'faltaEnvido',
]);
const bid = z.object({ kind: bidKind, by: seat, responder: seat });
const play = z.object({ seat, card: cards });
const trick = z.object({
  leader: seat,
  plays: z.array(play),
  winner: z.union([TeamSchema, z.literal('parda')]),
  nextLeader: seat,
});
const points = z.number().int().positive().max(30);
const handSummary = z.object({
  number: z.number().int().positive(),
  leader: seat,
  tricks: z.array(trick).max(3),
  plays: z.array(play).max(5),
  winner: TeamSchema,
  points,
});
const cause = z.enum(['salida', 'gracia', 'reconexiones']);

export const StoredTeamResultSchema = z.discriminatedUnion('reason', [
  z.object({
    winner: TeamSchema,
    scores,
    reason: z.literal('puntos'),
    bySeat: z.null(),
  }),
  z.object({
    winner: TeamSchema,
    scores,
    reason: z.literal('abandono'),
    bySeat: seat,
    cause,
  }),
]);

export const StoredTeamGameSchema = z.object({
  rulesVersion: z.literal('eq1'),
  capacity: TeamCapacitySchema,
  target: z.literal(30),
  scores,
  hand: z.object({
    number: z.number().int().positive(),
    mano: seat,
    pies: z.object({ A: seat, B: seat }),
    leader: seat,
    toPlay: seat,
    hands: z.array(z.array(cards).max(3)),
    initialHands: z.array(z.array(cards).length(3)),
    plays: z.array(play).max(5),
    tricks: z.array(trick).max(3),
    trucoLevel: level,
    lastAccepter: TeamSchema.nullable(),
    pending: bid.nullable(),
    suspendedTruco: bid.nullable(),
    envidoChain: z.array(z.enum(['envido', 'realEnvido'])).max(4),
    envidoResolved: z.boolean(),
  }),
  previousHand: handSummary.nullable(),
  result: StoredTeamResultSchema.nullable(),
  lastEvent: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('deal') }),
    z.object({ kind: z.literal('play'), by: seat }),
    z.object({ kind: z.literal('bid'), by: seat, bid: bidKind }),
    z.object({ kind: z.literal('response'), by: seat }),
    z.object({
      kind: z.literal('envido'),
      winner: TeamSchema,
      seat: seat.nullable(),
      value: z.number().int().min(0).max(33).nullable(),
      points,
    }),
    z.object({
      kind: z.literal('handEnd'),
      by: seat,
      reason: z.enum(['cartas', 'noQuiero', 'mazo']),
      winner: TeamSchema,
      points,
    }),
    z.object({ kind: z.literal('forfeit'), by: seat }),
  ]),
  clock: z
    .object({
      kind: z.enum(['play', 'respond']),
      seat,
      deadlineAt: z.number().int().positive(),
      remainingMs: z.number().int().nonnegative().nullable(),
    })
    .nullable(),
});
