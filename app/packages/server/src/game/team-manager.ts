import { randomInt, randomUUID } from 'node:crypto';
import {
  applyTeamAction,
  buildDeck,
  cardId,
  createTeamMatch,
  EngineError,
  forfeitTeamMatch,
  minimumTeamCard,
  seatIndex,
  tableOrder,
  teamActor,
  teamOf,
  type ForfeitCause,
  type SeatId,
  type Team,
  type TeamAction,
  type TeamCapacity,
  type TeamMatch,
} from '@limfosan/juego-truco';
import {
  TeamExitSchema,
  type ActionAck,
  type JoinResult,
  type JoinTeamInput,
  type TeamCommandInput,
  type TeamSnapshot,
  type TeamTableMeta,
} from '@limfosan/shared';
import { and, eq } from 'drizzle-orm';
import { tableSessions } from '../auth/sessions.js';
import type { AppConfig } from '../config.js';
import {
  gameEvents,
  games,
  tableSeats,
  tables,
  users,
  type Db,
  type DbTable,
  type TableSeat,
} from '../db/index.js';
import { getFlag } from '../flags.js';
import { bumpMetric } from '../metrics.js';
import type { MesaSocket } from './rooms.js';
import {
  insertTable,
  invalidSession,
  ManagerError,
  missingTable,
  noSeat,
  outdatedTable,
  withTableLock,
} from './runtime.js';
import { loadTeamGame, type TeamClock } from './team-state.js';
import { buildTeamSnapshot } from './views.js';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type Status = TeamSnapshot['table']['status'];
type Seat = TableSeat & { seat: SeatId; name: string };
type ValidSession = { userId: string; name: string; expiresAt: Date };
type Event = {
  actor: SeatId;
  action:
    | (TeamAction & { expectedSeq?: number })
    | { type: 'forfeit'; cause: ForfeitCause };
  commandId: string;
  server: boolean;
};

interface LiveTable {
  chain: Promise<void>;
  peers: Map<string, MesaSocket>;
  online: Set<SeatId>;
  publishedRevision: number | null;
  timer: NodeJS.Timeout | null;
  pending: number;
}

interface Draft {
  tx: Tx;
  table: DbTable & { capacity: TeamCapacity; status: Status };
  order: SeatId[];
  seats: Seat[];
  peers: Map<string, MesaSocket>;
  joining: MesaSocket | null;
  validSessions: Map<string, ValidSession>;
  seq: number;
  state: TeamMatch | null;
  clock: TeamClock | null;
  votes: Set<SeatId>;
  newCode: string | null;
  rematchPaused: boolean;
  newReservation: { id: string; deadlineAt: number } | null;
  events: Event[];
  starting: boolean;
  gameChanged: boolean;
  changed: boolean;
}

function shuffle() {
  const deck = buildDeck();
  for (let i = deck.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

const full = () => new ManagerError('mesa_llena', 'Mesa llena.');
const closed = () =>
  new ManagerError('mesa_cerrada', 'Esta mesa está cerrada.');
const paused = () =>
  new ManagerError('mesas_pausadas', 'Las mesas nuevas están pausadas.');
const staleExit = () =>
  new ManagerError('fase_vieja', 'La mesa cambió. Volvé a elegir qué hacer.');

function seatFor(draft: Draft, userId: string): Seat | undefined {
  return draft.seats.find((seat) => seat.userId === userId);
}

function livePeer(draft: Draft, socket: MesaSocket): boolean {
  const session = draft.validSessions.get(socket.data.sessionId);
  return (
    socket.connected &&
    session?.userId === socket.data.userId &&
    session.expiresAt.getTime() > Date.now()
  );
}

function onlineSeats(draft: Draft): Set<SeatId> {
  const present = new Set<SeatId>();
  for (const socket of draft.peers.values()) {
    const seat = seatFor(draft, socket.data.userId);
    if (seat && livePeer(draft, socket)) present.add(seat.seat);
  }
  return present;
}

function openSeat(draft: Draft, side: Team): SeatId | undefined {
  return draft.order.find(
    (seat) =>
      teamOf(seat) === side &&
      !draft.seats.some((taken) => taken.seat === seat),
  );
}

/**
 * Equipos en una sola instancia. Postgres es la fuente de verdad de cada
 * operación. Solo quedan sockets y temporizadores en memoria.
 */
export class TeamManager {
  private readonly live = new Map<string, LiveTable>();
  private stopped = false;

  constructor(
    private readonly config: AppConfig,
    private readonly db: Db,
  ) {}

  private room(id: string): LiveTable {
    let room = this.live.get(id);
    if (!room) {
      room = {
        chain: Promise.resolve(),
        peers: new Map(),
        online: new Set(),
        publishedRevision: null,
        timer: null,
        pending: 0,
      };
      this.live.set(id, room);
    }
    return room;
  }

  async createTable(
    userId: string,
    capacity: TeamCapacity,
    side: Team,
  ): Promise<DbTable> {
    const deadlineAt = Date.now() + this.config.graceSeconds * 1000;
    const row = await this.db.transaction(async (tx) => {
      if (!(await getFlag(tx, 'new_tables'))) throw paused();
      if (!(await getFlag(tx, 'team_tables'))) {
        throw new ManagerError(
          'equipos_pausados',
          'Las altas de equipos están pausadas.',
        );
      }
      const table = await insertTable(tx, { hostUserId: userId, capacity });
      await tx.insert(tableSeats).values({
        tableId: table.id,
        seat: side === 'A' ? 'p0' : 'p1',
        userId,
        reservedUntil: new Date(deadlineAt),
      });
      await bumpMetric(tx, 'tables_created');
      return table;
    });
    this.schedule(row.id, this.room(row.id), deadlineAt);
    return row;
  }

  meta(id: string, userId: string): Promise<TeamTableMeta> {
    return this.operate(id, null, async () => (draft) => {
      const { table } = draft;
      const waiting = table.status === 'waiting';
      const seated =
        table.status !== 'cancelled' && Boolean(seatFor(draft, userId));
      const capacity = table.capacity;
      const cupos =
        waiting && !table.rematchLocked
          ? {
              A:
                capacity / 2 -
                draft.seats.filter(({ seat }) => teamOf(seat) === 'A').length,
              B:
                capacity / 2 -
                draft.seats.filter(({ seat }) => teamOf(seat) === 'B').length,
            }
          : null;
      let availability: TeamTableMeta['availability'] = 'closed';
      if (waiting)
        availability = table.rematchLocked
          ? 'reserved'
          : cupos && cupos.A + cupos.B > 0
            ? 'open'
            : 'full';
      if (table.status === 'playing') availability = 'full';
      return { code: table.code, capacity, availability, seated, cupos };
    });
  }

  join(
    id: string,
    socket: MesaSocket,
    input: JoinTeamInput,
    ack: (reply: JoinResult) => void,
  ): Promise<void> {
    return this.operate(
      id,
      socket,
      async (draft) => {
        const member = seatFor(draft, socket.data.userId);
        if (input.intent === 'resume') {
          if (!member || draft.table.status === 'cancelled')
            throw new ManagerError(
              'sin_reserva',
              'Tu lugar ya no está reservado. Revisá los cupos.',
            );
        } else if (!member) {
          if (draft.table.status === 'playing') throw full();
          if (draft.table.status !== 'waiting') throw closed();
          if (draft.table.rematchLocked)
            throw new ManagerError(
              'solo_titulares',
              'Revancha reservada para los titulares.',
            );
          if (draft.seats.length === draft.table.capacity) throw full();
          if (!(await getFlag(draft.tx, 'new_tables'))) throw paused();
          const seat = openSeat(draft, input.side);
          if (!seat)
            throw new ManagerError(
              'equipo_lleno',
              'Ese equipo está lleno. Revisá los cupos.',
            );
          const [row] = await draft.tx
            .insert(tableSeats)
            .values({
              tableId: id,
              seat,
              userId: socket.data.userId,
              reservedUntil: new Date(
                Date.now() + this.config.graceSeconds * 1000,
              ),
            })
            .returning();
          draft.seats.push({
            ...row,
            seat,
            name: draft.validSessions.get(socket.data.sessionId)!.name,
          });
          draft.changed = true;
        }
        draft.peers.set(socket.id, socket);
        draft.joining = socket;
        return (committed) =>
          ack({ ok: true, snapshot: this.snapshotFor(committed, socket) });
      },
      { rematch: true },
    );
  }

  changeTeam(
    id: string,
    socket: MesaSocket,
    code: string,
    side: Team,
    ack: (reply: JoinResult) => void,
  ): Promise<void> {
    return this.operate(id, socket, async (draft) => {
      const seat = this.requireMember(draft, socket, code);
      if (draft.table.status !== 'waiting' || draft.table.rematchLocked) {
        throw new ManagerError(
          'equipos_fijos',
          'Los equipos ya están fijados.',
        );
      }
      if (teamOf(seat.seat) !== side) {
        const destination = openSeat(draft, side);
        if (!destination)
          throw new ManagerError(
            'equipo_lleno',
            'Ese equipo está lleno. Conservás tu lugar.',
          );
        await this.updateSeat(draft, seat, { seat: destination });
      }
      return (committed) =>
        ack({ ok: true, snapshot: this.snapshotFor(committed, socket) });
    });
  }

  applyCommand(
    id: string,
    socket: MesaSocket,
    input: TeamCommandInput,
  ): Promise<ActionAck> {
    return this.operate(id, socket, async (draft) => {
      const { seat } = this.requireMember(draft, socket, input.code);
      const [prior] = await draft.tx
        .select()
        .from(gameEvents)
        .where(
          and(
            eq(gameEvents.tableId, id),
            eq(gameEvents.commandId, input.commandId),
          ),
        );
      if (prior) {
        // La acción tiene estructura estricta y campos de orden variable en JSONB.
        const action = prior.action as Partial<{
          type: string;
          card: string;
          confirmed: boolean;
          expectedSeq: number;
        }>;
        const same =
          action.type === input.action.type &&
          action.expectedSeq === input.expectedSeq &&
          action.card ===
            ('card' in input.action ? input.action.card : undefined) &&
          action.confirmed ===
            ('confirmed' in input.action ? input.action.confirmed : undefined);
        if (prior.actor !== seat || prior.server || !same) {
          throw new ManagerError(
            'comando_conflictivo',
            'Esa orden ya se usó con otra jugada.',
          );
        }
        return () => ({ ok: true, seq: prior.seq, duplicate: true });
      }
      if (draft.table.status !== 'playing' || !draft.state)
        throw new ManagerError('sin_partida', 'La partida no está en curso.');
      if (input.expectedSeq !== draft.seq)
        throw new ManagerError(
          'secuencia_vieja',
          'La mesa avanzó. Volvé a elegir la jugada.',
        );
      if (draft.clock?.remainingMs !== null)
        throw new ManagerError(
          'en_gracia',
          'Esperá que vuelva quien debe actuar.',
        );
      try {
        this.action(draft, seat, input.action, input.commandId, false);
      } catch (err) {
        if (err instanceof EngineError)
          throw new ManagerError('jugada_ilegal', err.message);
        throw err;
      }
      return (committed) => ({ ok: true, seq: committed.seq });
    });
  }

  disconnect(id: string, socket: MesaSocket): Promise<void> {
    const room = this.live.get(id);
    if (this.stopped || !room) return Promise.resolve();
    const timer = room.timer;
    return this.operate(id, null, async (draft) => {
      draft.peers.delete(socket.id);
      return () => undefined;
    }).catch((err: unknown) => {
      if (!(err instanceof ManagerError))
        console.error('Error al procesar la desconexión de equipos');
      if (socket.data.binding?.id === id) socket.data.binding = undefined;
      if (
        this.live.get(id) === room &&
        room.timer === timer &&
        !(err instanceof ManagerError)
      )
        this.schedule(id, room, Date.now() + 250, true);
    });
  }

  leave(id: string, socket: MesaSocket, payload: unknown): Promise<void> {
    return this.operate(
      id,
      socket,
      async (draft) => {
        const parsed = TeamExitSchema.safeParse(payload);
        if (!parsed.success)
          throw new ManagerError(
            'salida_invalida',
            'Revisá qué querés hacer en esta mesa.',
          );
        const input = parsed.data;
        const member = this.requireMember(draft, socket, input.code);
        if (draft.table.status !== input.phase) throw staleExit();
        if (input.intent === 'forfeit') {
          this.expireDecision(draft);
          if (draft.state?.result) throw staleExit();
          this.forfeit(draft, member.seat, 'salida');
        } else if (draft.table.status === 'waiting') {
          if (draft.table.rematchLocked) this.cancel(draft);
          else await this.freeSeat(draft, member);
        } else if (
          draft.table.status === 'finished' &&
          !draft.table.newTableId &&
          draft.votes.delete(member.seat)
        ) {
          draft.changed = true;
        }
        for (const [socketId, peer] of draft.peers) {
          if (peer.data.userId === member.userId) draft.peers.delete(socketId);
        }
        return () => undefined;
      },
      { validateExitFirst: true },
    );
  }

  voteRematch(id: string, socket: MesaSocket): Promise<void> {
    return this.operate(
      id,
      socket,
      async (draft) => {
        const { seat } = this.requireMember(draft, socket);
        if (draft.table.status !== 'finished')
          throw new ManagerError('sin_terminar', 'La partida sigue en curso.');
        if (!draft.votes.has(seat)) {
          draft.votes.add(seat);
          draft.changed = true;
        }
        return () => undefined;
      },
      { rematch: true },
    );
  }

  private requireMember(draft: Draft, socket: MesaSocket, code?: string): Seat {
    const binding = socket.data.binding;
    const member = seatFor(draft, socket.data.userId);
    if (
      !member ||
      !binding ||
      binding.id !== draft.table.id ||
      binding.seat !== member.seat ||
      draft.peers.get(socket.id) !== socket ||
      (code !== undefined && code !== draft.table.code)
    )
      throw noSeat();
    return member;
  }

  private async readDraft(
    tx: Tx,
    id: string,
    room: LiveTable,
    request: MesaSocket | null,
  ): Promise<Draft> {
    const [row] = await tx
      .select()
      .from(tables)
      .where(eq(tables.id, id))
      .for('update');
    if (!row) throw missingTable();
    const { status, capacity } = row;
    if (
      (capacity !== 4 && capacity !== 6) ||
      (status !== 'waiting' &&
        status !== 'playing' &&
        status !== 'finished' &&
        status !== 'cancelled')
    )
      throw outdatedTable();
    const order = tableOrder(capacity);
    if (!order.some((s) => s === row.firstSeat)) throw outdatedTable();
    const seatRows = await tx
      .select({ seat: tableSeats, name: users.displayName })
      .from(tableSeats)
      .innerJoin(users, eq(tableSeats.userId, users.id))
      .where(eq(tableSeats.tableId, id))
      .orderBy(tableSeats.seat);
    const seats = seatRows.map(({ seat, name }) => {
      const index = order.find((s) => s === seat.seat);
      if (!index) throw outdatedTable();
      return { ...seat, seat: index, name };
    });
    const [stored] = await tx.select().from(games).where(eq(games.tableId, id));
    const dealt = status === 'playing' || status === 'finished';
    if (Boolean(stored) !== dealt || (dealt && seats.length !== capacity))
      throw outdatedTable();
    const loaded = dealt ? loadTeamGame(stored, capacity, status) : null;
    const votes = new Set<SeatId>();
    if (!Array.isArray(row.rematchVotes)) throw outdatedTable();
    for (const vote of row.rematchVotes) {
      const member = seats.find(({ seat }) => seat === vote);
      if (!member || status !== 'finished') throw outdatedTable();
      votes.add(member.seat);
    }
    const [rematch] = row.newTableId
      ? await tx
          .select({ code: tables.code })
          .from(tables)
          .where(eq(tables.id, row.newTableId))
      : [];

    const candidates = [...room.peers.values(), ...(request ? [request] : [])];
    const ids = [
      ...new Set(
        candidates
          .filter((socket) => socket.connected)
          .map((socket) => socket.data.sessionId),
      ),
    ];
    const valid = ids.length ? await tableSessions(tx, ids).for('share') : [];
    const draft: Draft = {
      tx,
      table: { ...row, status, capacity },
      order,
      seats,
      peers: new Map(),
      joining: null,
      validSessions: new Map(valid.map((session) => [session.id, session])),
      seq: stored?.version ?? 0,
      state: loaded?.state ?? null,
      clock: loaded?.clock ?? null,
      votes,
      newCode: rematch?.code ?? null,
      rematchPaused: false,
      newReservation: null,
      events: [],
      starting: false,
      gameChanged: false,
      changed: false,
    };
    for (const [key, socket] of room.peers) {
      const member = seatFor(draft, socket.data.userId);
      if (
        member &&
        socket.data.binding?.id === id &&
        socket.data.binding.seat === member.seat &&
        livePeer(draft, socket)
      ) {
        draft.peers.set(key, socket);
      }
    }
    return draft;
  }

  private operate<T>(
    id: string,
    socket: MesaSocket | null,
    work: (draft: Draft) => Promise<(committed: Draft) => T>,
    options: { rematch?: boolean; validateExitFirst?: boolean } = {},
  ): Promise<T> {
    const room = this.room(id);
    room.pending += 1;
    return withTableLock(room, async () => {
      const { draft, complete, failure } = await this.db.transaction(
        async (tx) => {
          const draft = await this.readDraft(tx, id, room, socket);
          if (draft.table.status === 'waiting')
            await this.reconcileWaiting(draft, onlineSeats(draft));
          if (!options.validateExitFirst) this.expireDecision(draft);
          let complete: ((committed: Draft) => T) | undefined;
          let failure: ManagerError | undefined;
          try {
            if (socket && !livePeer(draft, socket)) throw invalidSession();
            complete = await work(draft);
          } catch (err) {
            if (!(err instanceof ManagerError)) throw err;
            failure = err;
          }

          const online = onlineSeats(draft);
          if (draft.table.status === 'waiting') {
            await this.reconcileWaiting(draft, online);
            if (
              draft.table.status === 'waiting' &&
              online.size === draft.table.capacity
            )
              this.start(draft);
          }
          await this.reconcileClock(draft, online);
          if (
            draft.table.status === 'finished' &&
            !draft.table.newTableId &&
            draft.votes.size === draft.table.capacity
          ) {
            draft.rematchPaused =
              !(await getFlag(tx, 'new_tables')) ||
              !(await getFlag(tx, 'team_tables'));
            if (options.rematch && !failure && !draft.rematchPaused)
              await this.maybeRematch(draft, online);
          }
          if (
            room.online.size !== online.size ||
            [...online].some((seat) => !room.online.has(seat))
          )
            draft.changed = true;
          await this.save(draft);
          return { draft, complete, failure };
        },
      );
      this.publish(id, room, draft);
      if (failure) {
        if (socket && draft.peers.has(socket.id) && livePeer(draft, socket)) {
          socket.emit('mesa:estado', this.snapshotFor(draft, socket));
        }
        throw failure;
      }
      return complete!(draft);
    }).finally(() => {
      room.pending -= 1;
      if (
        room.pending === 0 &&
        !room.timer &&
        !room.peers.size &&
        this.live.get(id) === room
      )
        this.live.delete(id);
    });
  }

  private async updateSeat(
    draft: Draft,
    member: Seat,
    patch: Partial<Pick<Seat, 'seat' | 'reservedUntil' | 'reconnects'>>,
  ): Promise<void> {
    await draft.tx
      .update(tableSeats)
      .set(patch)
      .where(
        and(
          eq(tableSeats.tableId, draft.table.id),
          eq(tableSeats.userId, member.userId),
        ),
      );
    Object.assign(member, patch);
    draft.changed = true;
  }

  private async freeSeat(draft: Draft, member: Seat): Promise<void> {
    await draft.tx
      .delete(tableSeats)
      .where(
        and(
          eq(tableSeats.tableId, draft.table.id),
          eq(tableSeats.userId, member.userId),
        ),
      );
    draft.seats = draft.seats.filter((seat) => seat !== member);
    draft.changed = true;
    if (!draft.seats.length) this.cancel(draft);
  }

  private cancel(draft: Draft): void {
    draft.table.status = 'cancelled';
    draft.table.finishedAt = new Date();
    draft.changed = true;
  }

  private async reconcileWaiting(
    draft: Draft,
    online: Set<SeatId>,
  ): Promise<void> {
    const now = Date.now();
    for (const member of draft.seats) {
      const until = member.reservedUntil?.getTime();
      if (online.has(member.seat)) {
        if (until !== undefined)
          await this.updateSeat(draft, member, { reservedUntil: null });
      } else if (until === undefined) {
        await this.updateSeat(draft, member, {
          reservedUntil: new Date(now + this.config.graceSeconds * 1000),
        });
      } else if (until <= now) {
        if (draft.table.rematchLocked) {
          this.cancel(draft);
          return;
        }
        await this.freeSeat(draft, member);
      }
    }
  }

  private start(draft: Draft): void {
    const first = draft.order.find((seat) => seat === draft.table.firstSeat)!;
    draft.state = createTeamMatch(draft.table.capacity, shuffle(), first);
    draft.table.status = 'playing';
    draft.starting = true;
    this.resetClock(draft);
  }

  private resetClock(draft: Draft): void {
    const state = draft.state!;
    draft.clock = state.result
      ? null
      : {
          seat: teamActor(state),
          kind: state.hand.pending ? 'respond' : 'play',
          deadlineAt:
            Date.now() +
            1000 *
              (state.hand.pending
                ? this.config.turnRespondSeconds
                : this.config.turnPlaySeconds),
          remainingMs: null,
        };
    draft.gameChanged = true;
    draft.changed = true;
  }

  private action(
    draft: Draft,
    actor: SeatId,
    action: TeamAction,
    commandId: string,
    server: boolean,
  ): void {
    draft.state = applyTeamAction(draft.state!, actor, action, shuffle);
    this.record(draft, {
      actor,
      action: server ? action : { ...action, expectedSeq: draft.seq },
      commandId,
      server,
    });
  }

  private forfeit(draft: Draft, actor: SeatId, cause: ForfeitCause): void {
    draft.state = forfeitTeamMatch(draft.state!, actor, cause);
    this.record(draft, {
      actor,
      action: { type: 'forfeit', cause },
      commandId: randomUUID(),
      server: true,
    });
  }

  private record(draft: Draft, event: Event): void {
    draft.seq += 1;
    draft.events.push(event);
    if (draft.state!.result) {
      draft.table.status = 'finished';
      draft.table.finishedAt = new Date();
    }
    this.resetClock(draft);
  }

  private expireDecision(draft: Draft): void {
    const clock = draft.clock;
    if (!clock || clock.deadlineAt > Date.now()) return;
    if (clock.remainingMs !== null) {
      this.forfeit(draft, clock.seat, 'gracia');
    } else {
      const action: TeamAction =
        clock.kind === 'respond'
          ? { type: 'noQuiero' }
          : {
              type: 'play',
              card: cardId(minimumTeamCard(draft.state!, clock.seat)),
            };
      this.action(draft, clock.seat, action, randomUUID(), true);
    }
  }

  private async reconcileClock(
    draft: Draft,
    online: Set<SeatId>,
  ): Promise<void> {
    const clock = draft.clock;
    if (!clock) return;
    const now = Date.now();
    if (clock.remainingMs === null) {
      if (online.has(clock.seat)) return;
      clock.remainingMs = Math.max(0, clock.deadlineAt - now);
      clock.deadlineAt = now + this.config.graceSeconds * 1000;
    } else {
      if (!online.has(clock.seat)) return;
      const actor = draft.seats.find(({ seat }) => seat === clock.seat)!;
      await this.updateSeat(draft, actor, { reconnects: actor.reconnects + 1 });
      if (actor.reconnects > this.config.maxReconnects) {
        this.forfeit(draft, clock.seat, 'reconexiones');
        return;
      }
      clock.deadlineAt = now + clock.remainingMs;
      clock.remainingMs = null;
    }
    draft.gameChanged = true;
    draft.changed = true;
  }

  private async maybeRematch(draft: Draft, online: Set<SeatId>): Promise<void> {
    const { table, tx, state } = draft;
    if (
      table.status !== 'finished' ||
      table.newTableId ||
      draft.votes.size !== table.capacity ||
      online.size !== table.capacity
    )
      return;

    const [, firstSeat] = tableOrder(table.capacity, state!.hand.mano);
    const newTable = await insertTable(tx, {
      capacity: table.capacity,
      rematchLocked: true,
      firstSeat,
    });
    const deadlineAt = Date.now() + this.config.graceSeconds * 1000;
    await tx.insert(tableSeats).values(
      draft.seats.map(({ seat, userId }) => ({
        tableId: newTable.id,
        seat,
        userId,
        reservedUntil: new Date(deadlineAt),
      })),
    );
    await bumpMetric(tx, 'tables_created');
    draft.table.newTableId = newTable.id;
    draft.newCode = newTable.code;
    draft.newReservation = { id: newTable.id, deadlineAt };
    draft.changed = true;
  }

  private async save(draft: Draft): Promise<void> {
    const { tx, table, events } = draft;
    if (events.length) {
      const previous = draft.seq - events.length;
      await tx.insert(gameEvents).values(
        events.map((event, index) => ({
          ...event,
          tableId: table.id,
          seq: previous + index + 1,
        })),
      );
      if (draft.state?.result) {
        // Mantiene los contadores operativos sin salir de la transacción.
        await bumpMetric(tx, 'matches_completed');
        if (draft.state.result.reason === 'abandono')
          await bumpMetric(tx, 'match_abandons');
      }
    }
    if (draft.gameChanged && draft.state) {
      const values = {
        state: { ...draft.state, clock: draft.clock },
        version: draft.seq,
        result: draft.state.result,
        updatedAt: new Date(),
      };
      if (draft.starting) {
        // eq1 guarda el reparto concreto y obtiene azar nuevo por mano.
        await tx.insert(games).values({
          ...values,
          tableId: table.id,
          rulesVersion: 'eq1',
          seed: 0,
        });
      } else {
        await tx.update(games).set(values).where(eq(games.tableId, table.id));
      }
    }
    if (draft.changed) {
      table.revision += 1;
      await tx
        .update(tables)
        .set({
          revision: table.revision,
          status: table.status,
          finishedAt: table.finishedAt,
          rematchVotes: [...draft.votes],
          newTableId: table.newTableId,
        })
        .where(eq(tables.id, table.id));
    }
  }

  private snapshotFor(draft: Draft, socket: MesaSocket): TeamSnapshot {
    const member = this.requireMember(draft, socket);
    if (!livePeer(draft, socket)) throw invalidSession();
    const { table, seq, state, clock } = draft;
    const online = onlineSeats(draft);
    const seats = [...draft.seats]
      .sort((a, b) => seatIndex(a.seat) - seatIndex(b.seat))
      .map((seat) => ({
        seat: seat.seat,
        name: seat.name,
        side: teamOf(seat.seat),
        online: online.has(seat.seat),
        count: state?.hand.hands[seatIndex(seat.seat)].length ?? 0,
        reservedUntil:
          table.status === 'waiting'
            ? (seat.reservedUntil?.getTime() ?? null)
            : null,
      }));
    return buildTeamSnapshot(
      {
        table: {
          code: table.code,
          capacity: table.capacity,
          status: table.status,
          reserved: table.rematchLocked,
        },
        seq,
        revision: table.revision,
        state,
        seats,
        timers: clock
          ? {
              kind: clock.kind,
              seat: clock.seat,
              deadlineAt: clock.deadlineAt,
              grace: clock.remainingMs !== null,
            }
          : null,
        rematch: {
          votes: [...draft.votes],
          newCode: draft.newCode,
          paused: draft.rematchPaused,
        },
      },
      member.seat,
    );
  }

  private publish(id: string, room: LiveTable, draft: Draft): void {
    for (const [key, socket] of room.peers) {
      if (socket.data.binding?.id === id && !draft.peers.has(key))
        socket.data.binding = undefined;
    }
    let lostPresence = false;
    for (const [key, socket] of draft.peers) {
      const member = seatFor(draft, socket.data.userId);
      if (
        !member ||
        !livePeer(draft, socket) ||
        (draft.joining !== socket && socket.data.binding?.id !== id)
      ) {
        lostPresence = true;
        if (socket.data.binding?.id === id) socket.data.binding = undefined;
        draft.peers.delete(key);
        continue;
      }
      socket.data.binding = {
        id,
        code: draft.table.code,
        seat: member.seat,
        capacity: draft.table.capacity,
      };
    }
    room.peers = draft.peers;
    room.online = onlineSeats(draft);
    if (draft.table.revision !== room.publishedRevision) {
      for (const socket of room.peers.values()) {
        if (!livePeer(draft, socket)) continue;
        socket.emit('mesa:estado', this.snapshotFor(draft, socket));
        if (draft.newReservation && draft.newCode)
          socket.emit('mesa:revancha-lista', {
            code: draft.newCode,
            fromCode: draft.table.code,
          });
      }
      room.publishedRevision = draft.table.revision;
    }
    const deadlines = [...room.peers.values()].map((peer) =>
      draft.validSessions.get(peer.data.sessionId)!.expiresAt.getTime(),
    );
    if (draft.clock) deadlines.push(draft.clock.deadlineAt);
    if (draft.table.status === 'waiting') {
      for (const seat of draft.seats)
        if (seat.reservedUntil) deadlines.push(seat.reservedUntil.getTime());
    }
    if (lostPresence) deadlines.push(Date.now());
    this.schedule(id, room, Math.min(...deadlines));
    if (draft.newReservation) {
      const { id, deadlineAt } = draft.newReservation;
      this.schedule(id, this.room(id), deadlineAt);
    }
  }

  private schedule(
    id: string,
    room: LiveTable,
    at: number,
    retry = false,
  ): void {
    if (this.stopped) return;
    if (room.timer) clearTimeout(room.timer);
    room.timer = null;
    if (!Number.isFinite(at)) return;
    const timer = setTimeout(
      () => {
        if (room.timer !== timer) return;
        void this.operate(id, null, async () => () => undefined).catch(
          (err: unknown) => {
            if (
              this.stopped ||
              room.timer !== timer ||
              this.live.get(id) !== room
            )
              return;
            if (err instanceof ManagerError) {
              room.timer = null;
              if (!room.peers.size && !room.pending) this.live.delete(id);
              return;
            }
            console.error('Error en el reloj de equipos');
            this.schedule(id, room, Date.now() + (retry ? 1000 : 250), true);
          },
        );
      },
      Math.min(2_147_483_647, Math.max(0, at - Date.now())),
    );
    timer.unref();
    room.timer = timer;
  }

  clearMemory(): void {
    for (const room of this.live.values())
      if (room.timer) clearTimeout(room.timer);
    this.live.clear();
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    for (const room of this.live.values()) {
      if (room.timer) clearTimeout(room.timer);
      room.timer = null;
    }
    await Promise.all(Array.from(this.live.values(), ({ chain }) => chain));
  }
}
