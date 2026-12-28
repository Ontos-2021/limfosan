import type {
  Card,
  SeatId,
  Team,
  TeamAction,
  TeamBid,
  TeamCapacity,
  TeamEvent,
  TeamHandSummary,
  TeamPlay,
  TeamResult,
  TeamScores,
  TeamTrick,
  TrucoLevel,
} from '@limfosan/juego-truco';

export interface TeamSeatPresence {
  seat: SeatId;
  name: string;
  side: Team;
  online: boolean;
  count: number;
  reservedUntil: number | null;
}

export interface TeamHandView {
  number: number;
  mano: SeatId;
  pies: Record<Team, SeatId>;
  leader: SeatId;
  toPlay: SeatId;
  myCards: Card[];
  plays: TeamPlay[];
  tricks: TeamTrick[];
  pending: TeamBid | null;
  trucoLevel: TrucoLevel;
  previous: TeamHandSummary | null;
}

export interface TeamTimerView {
  kind: 'play' | 'respond';
  seat: SeatId;
  deadlineAt: number;
  grace: boolean;
}

export interface TeamSnapshot {
  v: 2;
  rulesVersion: 'eq1';
  table: {
    code: string;
    capacity: TeamCapacity;
    status: 'waiting' | 'playing' | 'finished' | 'cancelled';
    reserved: boolean;
  };
  revision: number;
  seq: number;
  me: { seat: SeatId; name: string; side: Team };
  seats: TeamSeatPresence[];
  scores: TeamScores;
  target: 30;
  hand: TeamHandView | null;
  actor: SeatId | null;
  allowed: TeamAction[];
  mazo: { points: number; to: Team } | null;
  response: { accept: number; reject: number } | null;
  lastEvent: TeamEvent | null;
  timers: TeamTimerView | null;
  result: TeamResult | null;
  rematch: { votes: SeatId[]; newCode: string | null; paused: boolean };
}

export interface TeamTableMeta {
  code: string;
  capacity: TeamCapacity;
  availability: 'open' | 'reserved' | 'full' | 'closed';
  seated: boolean;
  cupos: Record<Team, number> | null;
}

export type { SeatId, Team, TeamAction, TeamCapacity, TeamEvent, TeamResult };
