import { randomInt, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  applyAction,
  cardWeight,
  createMatch,
  EngineError,
  legalActions,
  other,
  type Action,
  type MatchState,
  type PlayerId,
} from '@limfosan/juego-truco';
import type { Greeting, MatchSnapshot } from '@limfosan/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { tableSessions } from '../auth/sessions.js';
import type { AppConfig } from '../config.js';
import {
  gameEvents,
  games,
  tableSeats,
  tables,
  users,
  type DbHandle,
} from '../db/index.js';
import { bumpMetric } from '../metrics.js';
import { buildSnapshot } from './views.js';

import { getFlag } from '../flags.js';
import type { MesaIo, MesaSocket } from './rooms.js';
import {
  insertTable,
  invalidSession,
  ManagerError,
  missingTable,
  noSeat,
  outdatedTable,
  withTableLock,
} from './runtime.js';
import { TeamManager } from './team-manager.js';

type Tx = Parameters<Parameters<DbHandle['db']['transaction']>[0]>[0];

export interface SeatRuntime {
  seat: PlayerId;
  userId: string;
  name: string;
  online: boolean;
  reconnects: number;
  socketIds: Set<string>;
}

export interface MatchResult {
  winner: PlayerId;
  reason: 'puntos' | 'abandono';
  bySeat: PlayerId | null;
}

interface DuelClock {
  seat: PlayerId;
  kind: 'play' | 'respond' | 'grace';
  deadlineAt: number;
}

interface DuelTimer {
  handle: NodeJS.Timeout;
  at: number;
  retry: boolean;
}

interface DuelPeer {
  socket: MesaSocket;
  member: SeatRuntime;
  expiresAt: number;
  name: string;
}

interface DuelPresence {
  peers: Map<string, DuelPeer>;
  changed: boolean;
}

export interface ActiveMatch {
  tableId: string;
  code: string;
  status: 'waiting' | 'playing' | 'finished';
  state: MatchState;
  version: number;
  /** Resultado final (puntos o abandono); null mientras se juega. */
  result: MatchResult | null;
  seats: Map<PlayerId, SeatRuntime>;
  rematchVotes: Set<PlayerId>;
  rematchNewCode: string | null;
  clock: DuelClock | null;
  timer: DuelTimer | null;
  /** Una escritura quedó sin respuesta: hay que releer antes de seguir. */
  stale: boolean;
  /** Cadena de promesas: serializa comandos por mesa (mutex). */
  chain: Promise<void>;
}

type StoredDuel = Pick<
  ActiveMatch,
  | 'code'
  | 'status'
  | 'state'
  | 'version'
  | 'result'
  | 'seats'
  | 'rematchVotes'
  | 'rematchNewCode'
>;

export interface CommandOutcome {
  ok: boolean;
  error?: string;
  duplicate?: boolean;
  seq?: number;
}

/**
 * Gestor autoritativo de partidas (E4).
 *
 * - El motor es pura transición; este gestor aporta identidad, persistencia,
 *   idempotencia, timers y broadcast.
 * - El estado vive en memoria para velocidad; cada transición se persiste en
 *   la misma operación (games + game_events) antes de confirmar.
 * - Ante un reinicio, las mesas se recargan perezosamente desde Postgres al
 *   reconectar el primer jugador.
 */
export class MatchManager {
  private readonly matches = new Map<string, ActiveMatch>();
  private readonly loading = new Map<string, Promise<ActiveMatch>>();
  private io: MesaIo | null = null;
  private stopped = false;
  readonly teams: TeamManager;

  constructor(
    private readonly config: AppConfig,
    private readonly db: DbHandle['db'],
  ) {
    this.teams = new TeamManager(config, db);
  }

  attachIo(io: MesaIo): void {
    this.io = io;
  }

  /* ------------------------- ciclo de vida ------------------------- */

  async createTable(
    hostUserId: string,
  ): Promise<{ tableId: string; code: string }> {
    return this.db.transaction(async (tx) => {
      if (!(await getFlag(tx, 'new_tables'))) {
        throw new ManagerError(
          'mesas_pausadas',
          'Las mesas nuevas están pausadas.',
        );
      }
      const row = await insertTable(tx, { hostUserId });
      await tx
        .insert(tableSeats)
        .values({ tableId: row.id, seat: 'p0', userId: hostUserId });
      await bumpMetric(tx, 'tables_created');
      return { tableId: row.id, code: row.code };
    });
  }

  async tableByCode(code: string) {
    const [row] = await this.db
      .select()
      .from(tables)
      .where(eq(tables.code, code));
    if (!row) throw missingTable();
    return row;
  }

  /** Une a un usuario a una mesa por código. Devuelve su asiento. */
  async joinByCode(
    code: string,
    userId: string,
    displayName: string,
  ): Promise<{ match: ActiveMatch; seat: PlayerId; rejoined: boolean }> {
    const row = await this.tableByCode(code.trim().toUpperCase());
    const match = await this.getOrLoad(row.id);

    return this.withLock(match, async () => {
      const existing = [...match.seats.values()].find(
        (s) => s.userId === userId,
      );
      // Quien ya está sentado puede volver siempre (revancha incluida).
      if (existing) {
        return { match, seat: existing.seat, rejoined: true };
      }
      if (match.status === 'finished') {
        throw new ManagerError('mesa_terminada', 'Esa partida ya terminó.');
      }
      if (match.seats.size >= 2) {
        throw new ManagerError('mesa_llena', 'La mesa ya tiene dos jugadores.');
      }
      if (match.status !== 'waiting') throw outdatedTable();
      if (!(await getFlag(this.db, 'new_tables'))) {
        throw new ManagerError(
          'mesas_pausadas',
          'Las mesas nuevas están pausadas.',
        );
      }
      const seat: PlayerId = match.seats.has('p0') ? 'p1' : 'p0';
      await this.write(match, async (tx) => {
        await tx
          .insert(tableSeats)
          .values({ tableId: match.tableId, seat, userId });
      });
      match.seats.set(seat, {
        seat,
        userId,
        name: displayName,
        online: false,
        reconnects: 0,
        socketIds: new Set(),
      });
      return { match, seat, rejoined: false };
    });
  }

  async getOrLoad(tableId: string): Promise<ActiveMatch> {
    const cached = this.matches.get(tableId);
    if (cached) return cached;
    const inflight = this.loading.get(tableId);
    if (inflight) return inflight;
    const pending = this.load(tableId).finally(() => {
      this.loading.delete(tableId);
    });
    this.loading.set(tableId, pending);
    return pending;
  }

  private async load(tableId: string): Promise<ActiveMatch> {
    const match: ActiveMatch = {
      tableId,
      ...(await this.readStored(tableId)),
      clock: null,
      timer: null,
      stale: false,
      chain: Promise.resolve(),
    };
    this.matches.set(tableId, match);
    return match;
  }

  private async readStored(tableId: string): Promise<StoredDuel> {
    const [row] = await this.db
      .select()
      .from(tables)
      .where(eq(tables.id, tableId))
      .limit(1);
    if (!row) throw missingTable();
    if (
      row.capacity !== 2 ||
      !['waiting', 'playing', 'finished'].includes(row.status)
    )
      throw outdatedTable();
    const seatRows = await this.db
      .select()
      .from(tableSeats)
      .where(eq(tableSeats.tableId, tableId));
    const seats = new Map<PlayerId, SeatRuntime>();
    for (const s of seatRows) {
      if (s.seat !== 'p0' && s.seat !== 'p1') throw outdatedTable();
      const [user] = await this.db
        .select({ displayName: users.displayName })
        .from(users)
        .where(eq(users.id, s.userId))
        .limit(1);
      seats.set(s.seat, {
        seat: s.seat,
        userId: s.userId,
        name: user?.displayName ?? 'Jugador',
        online: false,
        reconnects: s.reconnects,
        socketIds: new Set(),
      });
    }
    let state: MatchState;
    let version = 0;
    let result: MatchResult | null = null;
    if (row.status === 'waiting') {
      // Aún sin rival: estado provisorio sin cartas (se reparte al empezar).
      state = createMatch(randomInt(1, 2147483647));
      state.hand.hands = { p0: [], p1: [] };
      state.hand.initialHands = { p0: [], p1: [] };
      version = 0;
    } else {
      if (!seats.has('p0') || !seats.has('p1')) throw outdatedTable();
      const [game] = await this.db
        .select()
        .from(games)
        .where(eq(games.tableId, tableId))
        .limit(1);
      ({ state, version, result } = this.readDuelGame(game, row.status));
    }
    const [rematchRow] = row.newTableId
      ? await this.db
          .select({ code: tables.code })
          .from(tables)
          .where(eq(tables.id, row.newTableId))
          .limit(1)
      : [];
    return {
      code: row.code,
      status: row.status as ActiveMatch['status'],
      state,
      version,
      result,
      seats,
      rematchVotes: new Set((row.rematchVotes as PlayerId[] | null) ?? []),
      rematchNewCode: rematchRow?.code ?? null,
    };
  }

  /* ------------------------- comandos ------------------------- */

  /** Ejecuta un comando de jugador con idempotencia y persistencia. */
  async applyCommand(
    tableId: string,
    userId: string,
    commandId: string,
    action: Action,
    socketId: string,
  ): Promise<CommandOutcome> {
    const match = await this.getOrLoad(tableId);
    return this.withLock(match, async () => {
      const seat = await this.requirePeer(match, userId, socketId);

      const [existing] = await this.db
        .select({
          seq: gameEvents.seq,
          actor: gameEvents.actor,
          action: gameEvents.action,
          server: gameEvents.server,
        })
        .from(gameEvents)
        .where(
          and(
            eq(gameEvents.tableId, tableId),
            eq(gameEvents.commandId, commandId),
          ),
        )
        .limit(1);
      if (existing) {
        if (
          existing.actor !== seat ||
          existing.server ||
          !isDeepStrictEqual(existing.action, action)
        )
          return { ok: false, error: 'Esa orden ya se usó con otra jugada.' };
        return { ok: true, duplicate: true, seq: existing.seq };
      }
      if (match.status !== 'playing') {
        return { ok: false, error: 'La partida no está en curso.' };
      }

      let next: MatchState;
      try {
        next = applyAction(match.state, seat, action);
      } catch (err) {
        if (err instanceof EngineError) {
          return { ok: false, error: this.humanize(err.code) };
        }
        throw err;
      }
      await this.persistTransition(match, {
        commandId,
        actor: seat,
        action,
        next,
        server: false,
      });
      await this.refresh(match, true);
      return { ok: true, seq: match.version };
    });
  }

  /* ------------------------- presencia ------------------------- */

  async socketJoined(
    tableId: string,
    userId: string,
    socketId: string,
    confirm: (snapshot: MatchSnapshot) => void,
  ): Promise<void> {
    const match = await this.getOrLoad(tableId);
    return this.withLock(match, async () => {
      const seat = this.seatOf(match, userId);
      if (!seat) throw noSeat();
      const runtime = match.seats.get(seat)!;
      const alreadyJoined = runtime.socketIds.has(socketId);
      let registered = alreadyJoined;
      runtime.socketIds.add(socketId);
      try {
        const presence = await this.validatePeers(match);
        if (!presence.peers.has(socketId)) {
          this.updateLive(match, presence);
          throw invalidSession();
        }
        // Solo se computa como reconexión la vuelta del actor que estaba en gracia.
        const resumed =
          match.clock?.kind === 'grace' && match.clock.seat === seat;
        const reconnects = runtime.reconnects + Number(resumed);
        if (resumed && reconnects > this.config.maxReconnects) {
          await this.forfeit(
            match,
            seat,
            'demasiadas reconexiones',
            reconnects,
          );
        } else {
          await this.markJoined(this.db, match, seat, reconnects);
          if (resumed) {
            match.clock = null;
            this.reconcileClock(match);
          }
        }
        runtime.reconnects = reconnects;
        registered = true;
        if (match.status === 'waiting' && match.seats.size === 2) {
          await this.validatePeers(match);
          await this.startIfReady(match);
        }
        const peers = await this.refresh(match, true);
        const peer = peers.get(socketId);
        if (!peer || !this.canEmit(match, peer)) throw invalidSession();
        confirm(this.snapshotFor(match, seat));
      } catch (error) {
        if (!registered) runtime.socketIds.delete(socketId);
        throw error;
      }
    });
  }

  async socketLeft(
    tableId: string,
    userId: string,
    socketId: string,
  ): Promise<void> {
    const match = this.matches.get(tableId);
    if (this.stopped || !match) return;
    await this.withLock(match, async () => {
      if (this.stopped) return;
      const seat = this.seatOf(match, userId);
      if (!seat) return;
      const runtime = match.seats.get(seat)!;
      if (!runtime.socketIds.delete(socketId)) return;
      if (runtime.socketIds.size === 0) {
        await this.db
          .update(tableSeats)
          .set({ lastSeenAt: new Date() })
          .where(
            and(eq(tableSeats.tableId, tableId), eq(tableSeats.seat, seat)),
          );
      }
      await this.refresh(match);
    });
  }

  async duelForMeta(tableId: string): Promise<ActiveMatch> {
    const match = await this.getOrLoad(tableId);
    await this.withLock(match, async () => {
      if (
        match.timer ||
        [...match.seats.values()].some((member) => member.online)
      )
        await this.refresh(match);
    });
    return match;
  }

  async greet(
    tableId: string,
    userId: string,
    socketId: string,
    text: Greeting,
  ): Promise<void> {
    const match = this.matches.get(tableId);
    if (!match) return;
    await this.withLock(match, async () => {
      const peers = await this.refresh(match);
      const sender = peers.get(socketId);
      if (sender?.member.userId !== userId || !this.canEmit(match, sender))
        return;
      for (const peer of peers.values()) {
        if (peer !== sender && this.canEmit(match, peer))
          peer.socket.emit('mesa:saludo', { from: sender.name, text });
      }
    });
  }

  /* ------------------------- salir / revancha ------------------------- */

  /** Sale de la mesa. Si había partida en curso, es abandono. Devuelve el estado final. */
  async leave(
    tableId: string,
    userId: string,
    socketId: string,
  ): Promise<'waiting' | 'playing' | 'finished'> {
    const match = await this.getOrLoad(tableId);
    return this.withLock(match, async () => {
      const seat = this.seatOf(match, userId);
      if (!seat || !match.seats.get(seat)?.socketIds.has(socketId))
        return match.status;
      await this.requirePeer(match, userId, socketId);
      if (match.status === 'playing') {
        await this.forfeit(match, seat, 'abandonó la mesa');
        await this.refresh(match, true);
        return match.status;
      }
      await this.db
        .update(tableSeats)
        .set({ leftAt: new Date() })
        .where(and(eq(tableSeats.tableId, tableId), eq(tableSeats.seat, seat)));
      match.seats.get(seat)!.socketIds.clear();
      await this.refresh(match, true);
      return match.status;
    });
  }

  async voteRematch(
    tableId: string,
    userId: string,
    socketId: string,
  ): Promise<{ newCode: string | null }> {
    const match = await this.getOrLoad(tableId);
    return this.withLock(match, async () => {
      const seat = await this.requirePeer(match, userId, socketId);
      if (match.status !== 'finished') {
        throw new ManagerError('sin_terminar', 'La partida sigue en curso.');
      }
      if (match.rematchNewCode) return { newCode: match.rematchNewCode };
      if (!(await getFlag(this.db, 'new_tables'))) {
        throw new ManagerError(
          'mesas_pausadas',
          'Las mesas nuevas están pausadas.',
        );
      }
      const votes = new Set(match.rematchVotes).add(seat);
      if (votes.size >= 2 && match.seats.size >= 2) {
        const members = [...match.seats.values()];
        const seed = randomInt(1, 2147483647);
        const row = await this.write(match, async (tx) => {
          const row = await insertTable(tx, {
            hostUserId: members[0].userId,
            status: 'playing',
          });
          await tx.insert(tableSeats).values(
            members.map(({ seat, userId }) => ({
              tableId: row.id,
              seat,
              userId,
            })),
          );
          await tx.insert(games).values({
            tableId: row.id,
            state: createMatch(seed),
            rulesVersion: 'v1',
            seed,
          });
          const linked = await tx
            .update(tables)
            .set({ newTableId: row.id, rematchVotes: [...votes] })
            .where(and(eq(tables.id, tableId), isNull(tables.newTableId)))
            .returning({ id: tables.id });
          // Nunca se reemplaza una revancha ya creada: se deshace y se relee.
          if (!linked.length) throw new Error('La revancha ya existe.');
          await bumpMetric(tx, 'tables_created');
          return row;
        });
        match.rematchVotes = votes;
        match.rematchNewCode = row.code;
        await this.refresh(match, true, row.code);
        return { newCode: row.code };
      }
      await this.write(match, async (tx) => {
        await tx
          .update(tables)
          .set({ rematchVotes: [...votes] })
          .where(eq(tables.id, tableId));
      });
      match.rematchVotes = votes;
      await this.refresh(match, true);
      return { newCode: null };
    });
  }

  /* ------------------------- internas ------------------------- */

  private isBound(
    match: ActiveMatch,
    member: SeatRuntime,
    socket: MesaSocket,
  ): boolean {
    const { binding, userId } = socket.data;
    return (
      socket.connected &&
      binding?.id === match.tableId &&
      binding.capacity === 2 &&
      binding.seat === member.seat &&
      userId === member.userId
    );
  }

  private canEmit(
    match: ActiveMatch,
    { socket, member, expiresAt }: DuelPeer,
  ): boolean {
    return expiresAt > Date.now() && this.isBound(match, member, socket);
  }

  private async validatePeers(match: ActiveMatch): Promise<DuelPresence> {
    const candidates = new Map<string, MesaSocket>();
    for (const member of match.seats.values()) {
      for (const id of member.socketIds) {
        const socket = this.io?.sockets.sockets.get(id);
        if (socket && this.isBound(match, member, socket))
          candidates.set(id, socket);
      }
    }
    const ids = [
      ...new Set(
        [...candidates.values()].map((socket) => socket.data.sessionId),
      ),
    ];
    const valid = ids.length ? await tableSessions(this.db, ids) : [];
    const sessions = new Map(valid.map((session) => [session.id, session]));
    const peers = new Map<string, DuelPeer>();
    let changed = false;
    for (const member of match.seats.values()) {
      const wasOnline = member.online;
      for (const id of member.socketIds) {
        const socket = candidates.get(id);
        const session = socket && sessions.get(socket.data.sessionId);
        if (socket && session?.userId === member.userId) {
          const peer = {
            socket,
            member,
            expiresAt: session.expiresAt.getTime(),
            name: session.name,
          };
          if (this.canEmit(match, peer)) {
            peers.set(id, peer);
            continue;
          }
        }
        member.socketIds.delete(id);
        if (socket?.data.binding?.id === match.tableId)
          socket.data.binding = undefined;
      }
      member.online = member.socketIds.size > 0;
      changed ||= wasOnline !== member.online;
    }
    return { peers, changed };
  }

  private async requirePeer(
    match: ActiveMatch,
    userId: string,
    socketId: string,
  ): Promise<PlayerId> {
    const seat = this.seatOf(match, userId);
    if (!seat || !match.seats.get(seat)?.socketIds.has(socketId))
      throw noSeat();
    const peer = (await this.refresh(match)).get(socketId);
    if (!peer || !this.canEmit(match, peer)) throw invalidSession();
    return seat;
  }

  private async refresh(
    match: ActiveMatch,
    publish = false,
    rematchCode?: string,
  ): Promise<Map<string, DuelPeer>> {
    const presence = await this.validatePeers(match);
    this.updateLive(match, presence, publish, rematchCode);
    return presence.peers;
  }

  private updateLive(
    match: ActiveMatch,
    presence: DuelPresence,
    publish = false,
    rematchCode?: string,
  ): void {
    const { peers, changed } = presence;
    this.reconcileClock(match);
    const deadlineAt = Math.min(
      match.clock?.deadlineAt ?? Infinity,
      ...[...peers.values()].map(({ expiresAt }) => expiresAt),
    );
    const needsPublish = publish || changed || match.timer?.retry;
    this.schedule(match, deadlineAt);
    if (!needsPublish) return;
    for (const peer of peers.values()) {
      if (!this.canEmit(match, peer)) continue;
      peer.socket.emit(
        'mesa:estado',
        this.snapshotFor(match, peer.member.seat),
      );
      if (rematchCode && this.canEmit(match, peer))
        peer.socket.emit('mesa:revancha-lista', {
          code: rematchCode,
          fromCode: match.code,
        });
    }
  }

  private markJoined(
    db: Pick<DbHandle['db'], 'update'>,
    match: ActiveMatch,
    seat: PlayerId,
    reconnects: number,
  ) {
    return db
      .update(tableSeats)
      .set({ lastSeenAt: new Date(), leftAt: null, reconnects })
      .where(
        and(eq(tableSeats.tableId, match.tableId), eq(tableSeats.seat, seat)),
      );
  }

  /** Reparte cuando los dos titulares están conectados. */
  private async startIfReady(match: ActiveMatch): Promise<boolean> {
    if (
      match.status !== 'waiting' ||
      match.seats.size !== 2 ||
      [...match.seats.values()].some((member) => !member.online)
    )
      return false;
    await this.startMatch(match);
    return true;
  }

  private async startMatch(match: ActiveMatch): Promise<void> {
    const seed = randomInt(1, 2147483647);
    const state = createMatch(seed);
    await this.write(match, async (tx) => {
      await tx.insert(games).values({
        tableId: match.tableId,
        state,
        version: 0,
        rulesVersion: 'v1',
        seed,
      });
      await tx
        .update(tables)
        .set({ status: 'playing' })
        .where(eq(tables.id, match.tableId));
    });
    match.state = state;
    match.version = 0;
    match.status = 'playing';
    this.reconcileClock(match);
  }

  private readDuelGame(
    game: typeof games.$inferSelect | undefined,
    status: string,
  ): Pick<ActiveMatch, 'state' | 'version' | 'result'> {
    if (
      !game ||
      game.rulesVersion !== 'v1' ||
      (status !== 'playing' && status !== 'finished') ||
      (game.state as Partial<MatchState> | null)?.rulesVersion !== 'v1'
    )
      throw outdatedTable();
    const state = game.state as MatchState;
    if (
      !Array.isArray(state.hand?.hands?.p0) ||
      !Array.isArray(state.hand?.hands?.p1) ||
      (state.status !== 'playing' && state.status !== 'over')
    )
      throw outdatedTable();
    const stored = game.result as Partial<MatchResult> | null;
    let result: MatchResult | null = null;
    if (stored?.winner)
      result = {
        winner: stored.winner,
        reason: stored.reason ?? 'puntos',
        bySeat: stored.bySeat ?? null,
      };
    else if (state.status === 'over' && state.winner)
      result = {
        winner: state.winner,
        reason: 'puntos',
        bySeat: state.lastEvent.by,
      };
    if (
      (status === 'finished') !== Boolean(result) ||
      (result && result.winner !== 'p0' && result.winner !== 'p1')
    )
      throw outdatedTable();
    return { state, version: game.version, result };
  }

  private async write<T>(
    match: ActiveMatch,
    work: (tx: Tx) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.db.transaction(work);
    } catch (err) {
      // El commit puede haberse aplicado aunque se haya perdido su respuesta.
      match.stale = true;
      throw err;
    }
  }

  /** Relee lo guardado tras una escritura incierta. Devuelve si cambió algo. */
  private async restoreStored(match: ActiveMatch): Promise<boolean> {
    if (!match.stale) return false;
    const { seats, ...stored } = await this.readStored(match.tableId);
    match.stale = false;
    const moved =
      stored.version !== match.version || stored.status !== match.status;
    const joined = [...seats].filter(([seat]) => !match.seats.has(seat));
    if (
      !moved &&
      !joined.length &&
      stored.rematchVotes.size === match.rematchVotes.size &&
      stored.rematchNewCode === match.rematchNewCode
    )
      return false;
    // Los titulares ya cargados conservan sus conexiones vivas.
    for (const [seat, member] of joined) match.seats.set(seat, member);
    Object.assign(match, stored);
    if (moved) match.clock = null;
    return true;
  }

  private async persistTransition(
    match: ActiveMatch,
    op: {
      commandId: string;
      actor: PlayerId | null;
      action: Action;
      next: MatchState;
      server: boolean;
    },
  ): Promise<void> {
    const seq = match.version + 1;
    await this.write(match, async (tx) => {
      await tx.insert(gameEvents).values({
        tableId: match.tableId,
        seq,
        commandId: op.commandId,
        actor: op.actor,
        action: op.action as unknown as Record<string, unknown>,
        server: op.server,
      });
      const finished = op.next.status === 'over';
      await tx
        .update(games)
        .set({
          state: op.next as unknown as Record<string, unknown>,
          version: seq,
          updatedAt: new Date(),
          ...(finished
            ? {
                result: {
                  winner: op.next.winner,
                  scores: op.next.scores,
                  reason: 'puntos',
                  bySeat: op.actor,
                },
              }
            : {}),
        })
        .where(eq(games.tableId, match.tableId));
      if (finished) {
        await tx
          .update(tables)
          .set({ status: 'finished', finishedAt: new Date() })
          .where(eq(tables.id, match.tableId));
        await bumpMetric(tx, 'matches_completed');
      }
    });
    match.state = op.next;
    match.version = seq;
    match.clock = null;
    if (op.next.status === 'over' && op.next.winner) {
      match.status = 'finished';
      match.result = {
        winner: op.next.winner,
        reason: 'puntos',
        bySeat: op.actor,
      };
    }
    this.reconcileClock(match);
  }

  private seatOf(match: ActiveMatch, userId: string): PlayerId | null {
    for (const s of match.seats.values()) {
      if (s.userId === userId) return s.seat;
    }
    return null;
  }

  /** ¿Quién debe actuar ahora? (responde un canto, o le toca jugar). */
  private actorToMove(match: ActiveMatch): PlayerId {
    const pending = match.state.hand.pending;
    if (pending) return other(pending.by);
    return match.state.hand.toPlay;
  }

  private reconcileClock(match: ActiveMatch): void {
    if (match.status !== 'playing') {
      match.clock = null;
      return;
    }
    const seat = this.actorToMove(match);
    const kind = !match.seats.get(seat)?.online
      ? 'grace'
      : match.state.hand.pending
        ? 'respond'
        : 'play';
    if (match.clock?.seat === seat && match.clock.kind === kind) return;
    const seconds = {
      grace: this.config.graceSeconds,
      play: this.config.turnPlaySeconds,
      respond: this.config.turnRespondSeconds,
    }[kind];
    match.clock = { seat, kind, deadlineAt: Date.now() + seconds * 1000 };
  }

  private schedule(
    match: ActiveMatch,
    deadlineAt: number,
    retry = false,
  ): void {
    if (this.stopped || this.matches.get(match.tableId) !== match) return;
    if (match.timer?.at === deadlineAt && match.timer.retry === retry) return;
    this.clearTimer(match);
    if (!Number.isFinite(deadlineAt)) return;
    const timer = setTimeout(
      () => {
        void withTableLock(match, async () => {
          if (this.stopped || match.timer?.handle !== timer) return;
          match.timer = null;
          try {
            const restored = await this.restoreStored(match);
            const presence = await this.validatePeers(match);
            if (this.stopped || this.matches.get(match.tableId) !== match)
              return;
            const started = await this.startIfReady(match);
            this.reconcileClock(match);
            const clock = match.clock;
            if (clock && clock.deadlineAt <= Date.now()) {
              await this.expireDecision(match, clock);
              await this.refresh(match, true);
            } else {
              this.updateLive(match, presence, retry || restored || started);
            }
          } catch (err) {
            console.error('Error en el reloj del duelo');
            if (!(err instanceof ManagerError))
              this.schedule(match, Date.now() + (retry ? 1000 : 250), true);
          }
        });
      },
      Math.min(2_147_483_647, Math.max(0, deadlineAt - Date.now())),
    );
    timer.unref();
    match.timer = { handle: timer, at: deadlineAt, retry };
  }

  private async expireDecision(
    match: ActiveMatch,
    { seat, kind }: DuelClock,
  ): Promise<void> {
    if (kind === 'grace') {
      await this.forfeit(match, seat, 'se agotó el tiempo de reconexión');
      return;
    }
    const legal = legalActions(match.state, seat);
    let action: Action | undefined;
    if (kind === 'respond') {
      action = legal.find((candidate) => candidate.type === 'noQuiero');
    } else {
      // Juega la carta más baja disponible (determinista y documentado).
      const [lowest] = [...match.state.hand.hands[seat]].sort(
        (a, b) => cardWeight(a) - cardWeight(b) || a.rank - b.rank,
      );
      if (lowest && legal.some((candidate) => candidate.type === 'play'))
        action = {
          type: 'play',
          card: `${lowest.rank}-${lowest.suit.slice(0, -1)}`,
        };
    }
    action ??= legal.find((candidate) => candidate.type === 'mazo');
    if (!action) throw outdatedTable();
    await this.persistTransition(match, {
      commandId: randomUUID(),
      actor: seat,
      action,
      next: applyAction(match.state, seat, action),
      server: true,
    });
  }

  private async forfeit(
    match: ActiveMatch,
    seat: PlayerId,
    detail: string,
    reconnects?: number,
  ): Promise<void> {
    const winner = other(seat);
    await this.write(match, async (tx) => {
      if (reconnects !== undefined)
        await this.markJoined(tx, match, seat, reconnects);
      await tx
        .update(games)
        .set({
          result: {
            winner,
            scores: match.state.scores,
            reason: 'abandono',
            bySeat: seat,
            detail,
          },
          updatedAt: new Date(),
        })
        .where(eq(games.tableId, match.tableId));
      await tx
        .update(tables)
        .set({ status: 'finished', finishedAt: new Date() })
        .where(eq(tables.id, match.tableId));
      await bumpMetric(tx, 'match_abandons');
      await bumpMetric(tx, 'matches_completed');
    });
    match.status = 'finished';
    match.result = { winner, reason: 'abandono', bySeat: seat };
    match.clock = null;
  }

  private clearTimer(match: ActiveMatch): void {
    if (match.timer) clearTimeout(match.timer.handle);
    match.timer = null;
  }

  private snapshotFor(match: ActiveMatch, seat: PlayerId) {
    return buildSnapshot(
      {
        code: match.code,
        status: match.status,
        seq: match.version,
        state: match.state,
        seats: [...match.seats.values()].map((s) => ({
          seat: s.seat,
          name: s.name,
          online: s.online,
        })),
        result: this.resultView(match),
        timers:
          match.clock && match.clock.kind !== 'grace'
            ? {
                kind: match.clock.kind,
                seat: match.clock.seat,
                deadlineAt: match.clock.deadlineAt,
              }
            : null,
        rematchVotes: [...match.rematchVotes],
        rematchNewCode: match.rematchNewCode,
      },
      seat,
    );
  }

  private resultView(match: ActiveMatch) {
    if (match.status !== 'finished') return null;
    return match.result;
  }

  private withLock<T>(match: ActiveMatch, fn: () => Promise<T>): Promise<T> {
    return withTableLock(match, async () => {
      try {
        if (await this.restoreStored(match)) await this.refresh(match, true);
        return await fn();
      } catch (error) {
        if (!(error instanceof ManagerError))
          this.schedule(match, Date.now() + 250, true);
        throw error;
      }
    });
  }

  private humanize(code: string): string {
    switch (code) {
      case 'ILLEGAL_ACTION':
        return 'Esa jugada no es legal en este momento.';
      case 'CARD_NOT_HELD':
        return 'Esa carta ya no está en tu mano.';
      case 'NO_PENDING':
        return 'No hay canto pendiente.';
      case 'MATCH_OVER':
        return 'La partida ya terminó.';
      default:
        return 'Jugada rechazada.';
    }
  }

  /** Solo pruebas: vacía el registro en memoria (simula reinicio). */
  clearMemoryForTests(): void {
    this.teams.clearMemory();
    for (const match of this.matches.values()) this.clearTimer(match);
    this.matches.clear();
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    for (const match of this.matches.values()) this.clearTimer(match);
    await Promise.all([
      this.teams.shutdown(),
      ...Array.from(this.matches.values(), ({ chain }) => chain),
    ]);
  }
}
