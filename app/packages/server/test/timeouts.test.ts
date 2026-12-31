import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActionAck, JoinResult, MatchSnapshot } from '@limfosan/shared';
import { ioClient, request, type ClientSocket } from './helpers.js';
import { createTestStack, type TestStack } from './helpers.js';
import { cardWeight } from '@limfosan/juego-truco';
import { eq } from 'drizzle-orm';
import { gameEvents, games, tables, tableSeats } from '../src/db/index.js';
import { setFlag } from '../src/flags.js';
import * as teams from './team-fixtures.js';

async function guestCookie(stack: TestStack, name: string): Promise<string> {
  const res = await request(stack.app)
    .post('/api/session/guest')
    .send({ displayName: name });
  expect(res.status).toBe(200);
  const raw = res.headers['set-cookie'] as unknown as string[];
  const sid = /mesa_sid=([^;]+)/.exec(raw.join(';'))?.[1];
  if (!sid) throw new Error('sin cookie');
  return `mesa_sid=${sid}`;
}

async function guestCsrf(stack: TestStack, cookie: string): Promise<string> {
  const me = await request(stack.app).get('/api/auth/me').set('Cookie', cookie);
  return me.body.csrfToken as string;
}

async function createTable(stack: TestStack, cookie: string): Promise<string> {
  const csrf = await guestCsrf(stack, cookie);
  const res = await request(stack.app)
    .post('/api/mesas')
    .set('Cookie', cookie)
    .set('x-csrf-token', csrf)
    .send({});
  expect(res.status).toBe(201);
  return res.body.code as string;
}

function connect(url: string, cookie: string): Promise<ClientSocket> {
  const socket = ioClient(url, {
    extraHeaders: { cookie },
    transports: ['websocket', 'polling'],
  }) as ClientSocket;
  return new Promise((resolve, reject) => {
    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', (err) => reject(err));
    setTimeout(() => reject(new Error('sin conexión socket')), 10000);
  });
}

function emitAck<T>(
  socket: ClientSocket,
  event: string,
  ...args: unknown[]
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`timeout en ${event}`)),
      10000,
    );
    const emit = socket.emit.bind(socket) as (...call: unknown[]) => unknown;
    emit(event, ...args, (res: T) => {
      clearTimeout(timer);
      resolve(res);
    });
  });
}

describe('timeouts de turno y gracia', () => {
  let stack: TestStack | undefined;

  afterEach(async () => {
    const current = stack;
    stack = undefined;
    await current?.close();
  });

  it('sin jugar a tiempo, el servidor juega la carta más baja', async () => {
    stack = await createTestStack({ TURN_PLAY_SECONDS: '1' });
    const ca = await guestCookie(stack, 'Lento A');
    const cb = await guestCookie(stack, 'Lento B');
    const code = await createTable(stack, ca);
    const sa = await connect(stack.url, ca);
    const sb = await connect(stack.url, cb);
    try {
      await emitAck(sa, 'mesa:unirse', { code });
      await emitAck(sb, 'mesa:unirse', { code });
      // Nadie actúa: el timer (1 s) juega por p0.
      const estado = await new Promise<MatchSnapshot>((resolve) => {
        sb.on('mesa:estado', (snap: MatchSnapshot) => {
          if (snap.hand.played.length >= 1) resolve(snap);
        });
      });
      expect(estado.hand.played).toHaveLength(1);
      expect(estado.hand.toPlay).toBe('p1');
    } finally {
      sa.disconnect();
      sb.disconnect();
    }
  });

  it('sin responder un canto, vale como "no quiero"', async () => {
    stack = await createTestStack({ TURN_RESPOND_SECONDS: '1' });
    const ca = await guestCookie(stack, 'Canto A');
    const cb = await guestCookie(stack, 'Canto B');
    const code = await createTable(stack, ca);
    const sa = await connect(stack.url, ca);
    const sb = await connect(stack.url, cb);
    try {
      await emitAck(sa, 'mesa:unirse', { code });
      await emitAck(sb, 'mesa:unirse', { code });
      const truco = await emitAck<{ ok: boolean }>(sa, 'mesa:accion', {
        commandId: randomUUID(),
        action: { type: 'truco' },
      });
      expect(truco.ok).toBe(true);
      // B no responde: al segundo, no-quiero automático → A suma 1.
      const fin = await new Promise<MatchSnapshot>((resolve) => {
        sa.on('mesa:estado', (snap: MatchSnapshot) => {
          if (snap.scores.p0 >= 1) resolve(snap);
        });
      });
      expect(fin.scores).toEqual({ p0: 1, p1: 0 });
    } finally {
      sa.disconnect();
      sb.disconnect();
    }
  });

  it('desconexión sin regreso = abandono; tope de reconexiones', async () => {
    stack = await createTestStack({ GRACE_SECONDS: '1', MAX_RECONNECTS: '0' });
    const ca = await guestCookie(stack, 'Firme A');
    const cb = await guestCookie(stack, 'Ido B');
    const code = await createTable(stack, ca);
    const sa = await connect(stack.url, ca);
    const sb = await connect(stack.url, cb);
    const fin = new Promise<MatchSnapshot>((resolve) => {
      sa.on('mesa:estado', (snap: MatchSnapshot) => {
        if (snap.table.status === 'finished') resolve(snap);
      });
    });
    try {
      await emitAck(sa, 'mesa:unirse', { code });
      await emitAck(sb, 'mesa:unirse', { code });
      // A juega para que le toque a B, y B se desconecta.
      const snap0 = await emitAck<{ ok: boolean; snapshot: MatchSnapshot }>(
        sa,
        'mesa:unirse',
        {
          code,
        },
      );
      const play = snap0.snapshot.allowed.find((x) => x.type === 'play');
      if (!play) throw new Error('A sin jugadas');
      await emitAck(sa, 'mesa:accion', {
        commandId: randomUUID(),
        action: play,
      });
      sb.disconnect();
      const end = await fin;
      expect(end.result?.reason).toBe('abandono');
      expect(end.result?.winner).toBe('p0');
    } finally {
      sa.disconnect();
    }
  });

  it('desconectar al actor después de shutdown no rearma la gracia del duelo', async () => {
    stack = await createTestStack();
    const ca = await guestCookie(stack, 'Cierre A');
    const cb = await guestCookie(stack, 'Cierre B');
    const code = await createTable(stack, ca);
    const sa = await connect(stack.url, ca);
    const sb = await connect(stack.url, cb);
    try {
      await emitAck(sa, 'mesa:unirse', { code });
      const joined = await emitAck<JoinResult>(sb, 'mesa:unirse', { code });
      expect(joined.ok).toBe(true);
      const { id } = await stack.manager.tableByCode(code);
      const match = await stack.manager.getOrLoad(id);
      const actor = match.seats.get('p0')!;
      const socketId = sa.id!;
      expect(match.state.hand.toPlay).toBe(actor.seat);
      expect(actor.socketIds.has(socketId)).toBe(true);
      expect(match.clock).toMatchObject({ kind: 'play', seat: 'p0' });
      expect(match.timer).not.toBeNull();

      await stack.manager.shutdown();
      await stack.manager.socketLeft(id, actor.userId, socketId);

      expect(match.timer).toBeNull();
      expect(match.clock?.kind).toBe('play');
    } finally {
      sa.disconnect();
      sb.disconnect();
    }
  });

  it.each([
    ['turno', 'antes'],
    ['gracia', 'antes'],
    ['turno', 'después'],
    ['gracia', 'después'],
  ] as const)(
    'el reloj de %s del duelo se recupera de un error %s de confirmar sin registrar datos privados',
    async (kind, failure) => {
      stack = await createTestStack(
        kind === 'turno' ? { TURN_PLAY_SECONDS: '1' } : { GRACE_SECONDS: '1' },
      );
      const ca = await guestCookie(stack, 'Reloj actor');
      const cb = await guestCookie(stack, 'Reloj rival');
      const code = await createTable(stack, ca);
      const sa = await connect(stack.url, ca);
      const sb = await connect(stack.url, cb);
      const snapshots: MatchSnapshot[] = [];
      sb.on('mesa:estado', (snap: MatchSnapshot) => snapshots.push(snap));
      try {
        await emitAck(sa, 'mesa:unirse', { code });
        await emitAck(sb, 'mesa:unirse', { code });
        const fault = failNextTransaction(stack, failure === 'después');
        try {
          if (kind === 'gracia') sa.disconnect();
          await fault.injected;
          await expect.poll(() => fault.log.mock.calls.length).toBe(1);
          await expect
            .poll(() => snapshots.at(-1)?.[kind === 'turno' ? 'seq' : 'result'])
            .toEqual(
              kind === 'turno'
                ? 1
                : {
                    winner: 'p1',
                    bySeat: 'p0',
                    reason: 'abandono',
                    scores: { p0: 0, p1: 0 },
                  },
            );
          const db = stack.handle.db;
          const [row] = await db.select().from(games);
          const events = await db.select().from(gameEvents);
          if (kind === 'turno') {
            expect(row.version).toBe(1);
            expect(events).toMatchObject([
              { seq: 1, actor: 'p0', server: true },
            ]);
          } else {
            expect(row.version).toBe(0);
            expect(row.result).toMatchObject({
              winner: 'p1',
              reason: 'abandono',
              bySeat: 'p0',
            });
            expect(events).toEqual([]);
          }
          expect(fault.transaction).toHaveBeenCalledTimes(
            failure === 'antes' ? 2 : 1,
          );
          fault.expectPrivate();
        } finally {
          fault.restore();
        }
      } finally {
        sa.disconnect();
        sb.disconnect();
      }
    },
  );

  it.each([
    ['asiento', 'antes'],
    ['asiento', 'después'],
    ['reparto', 'antes'],
    ['reparto', 'después'],
  ] as const)(
    'el duelo recupera el %s si se pierde la respuesta %s de confirmar, con un solo reparto',
    async (step, failure) => {
      stack = await createTestStack();
      const db = stack.handle.db;
      const ca = await guestCookie(stack, 'Inicio A');
      const cb = await guestCookie(stack, 'Inicio B');
      const cc = await guestCookie(stack, 'Inicio C');
      const code = await createTable(stack, ca);
      const sockets: ClientSocket[] = [];
      const open = async (cookie: string) => {
        const socket = await connect(stack!.url, cookie);
        sockets.push(socket);
        return socket;
      };
      try {
        const sa = await open(ca);
        const sb = await open(cb);
        await emitAck(sa, 'mesa:unirse', { code });
        let [waiting, last] = [sa, sb];
        if (step === 'reparto') {
          // Los dos asientos ya están guardados: el próximo ingreso solo reparte.
          sa.disconnect();
          const { id } = await stack.manager.tableByCode(code);
          const match = await stack.manager.getOrLoad(id);
          await expect.poll(() => match.seats.get('p0')?.online).toBe(false);
          expect(
            (await emitAck<JoinResult>(sb, 'mesa:unirse', { code })).snapshot
              ?.table.status,
          ).toBe('waiting');
          [waiting, last] = [sb, await open(ca)];
        }
        const states: MatchSnapshot[] = [];
        waiting.on('mesa:estado', (snap: MatchSnapshot) => states.push(snap));

        const fault = failNextTransaction(stack, failure === 'después');
        try {
          const lost = await emitAck<JoinResult>(last, 'mesa:unirse', { code });
          expect(lost.ok).toBe(false);
          expectPrivateError(lost);
          if (step === 'asiento' && failure === 'después') {
            const other = await emitAck<JoinResult>(
              await open(cc),
              'mesa:unirse',
              { code },
            );
            expect(other.ok).toBe(false);
            expect(other.error).toContain('dos jugadores');
          }
          const back = await emitAck<JoinResult>(last, 'mesa:unirse', { code });
          expect(back.ok, back.error).toBe(true);
          expect(back.snapshot?.table.status).toBe('playing');
          await expect.poll(() => states.at(-1)?.table.status).toBe('playing');

          const seats = await db
            .select()
            .from(tableSeats)
            .orderBy(tableSeats.seat);
          expect(seats.map(({ seat }) => seat)).toEqual(['p0', 'p1']);
          expect(new Set(seats.map(({ userId }) => userId)).size).toBe(2);
          const stored = await db.select().from(games);
          expect(stored).toHaveLength(1);
          const { hand } = stored[0].state as {
            hand: { hands: Record<string, unknown> };
          };
          for (const snap of [back.snapshot as MatchSnapshot, states.at(-1)!])
            expect(snap.hand.myCards).toEqual(hand.hands[snap.me.seat]);
          fault.expectPrivate();
        } finally {
          fault.restore();
        }
      } finally {
        for (const socket of sockets) socket.disconnect();
      }
    },
  );

  it('si el reparto falla antes de guardarse, empieza solo sin que nadie reintente', async () => {
    stack = await createTestStack();
    const ca = await guestCookie(stack, 'Solo A');
    const cb = await guestCookie(stack, 'Solo B');
    const code = await createTable(stack, ca);
    const sb = await connect(stack.url, cb);
    const sa = await connect(stack.url, ca);
    const states: MatchSnapshot[] = [];
    sb.on('mesa:estado', (snap: MatchSnapshot) => states.push(snap));
    try {
      await emitAck(sb, 'mesa:unirse', { code });
      const fault = failNextTransaction(stack);
      try {
        await emitAck(sa, 'mesa:unirse', { code });
        await expect.poll(() => states.at(-1)?.table.status).toBe('playing');
        expect(await stack.handle.db.select().from(games)).toHaveLength(1);
      } finally {
        fault.restore();
      }
    } finally {
      sa.disconnect();
      sb.disconnect();
    }
  });

  it.each([
    ['primer', 'antes de confirmar'],
    ['primer', 'después de confirmar'],
    ['último', 'antes de confirmar'],
    ['último', 'después de confirmar'],
    ['último', 'al avisar'],
  ] as const)(
    'el %s voto de revancha se reintenta tras un error %s sin duplicar la mesa',
    async (vote, failure) => {
      stack = await createTestStack();
      const db = stack.handle.db;
      const ca = await guestCookie(stack, 'Voto A');
      const cb = await guestCookie(stack, 'Voto B');
      const code = await createTable(stack, ca);
      const sa = await connect(stack.url, ca);
      const sb = await connect(stack.url, cb);
      const states = new Map<ClientSocket, MatchSnapshot>();
      for (const socket of [sa, sb])
        socket.on('mesa:estado', (snap: MatchSnapshot) => {
          if (snap.table.code === code) states.set(socket, snap);
        });
      try {
        await emitAck(sa, 'mesa:unirse', { code });
        await emitAck(sb, 'mesa:unirse', { code });
        await emitAck(sa, 'mesa:salir');
        if (vote === 'último')
          expect(await emitAck<ActionAck>(sa, 'mesa:revancha')).toEqual({
            ok: true,
          });
        const voter = vote === 'primer' ? sa : sb;
        const fault = failNextTransaction(
          stack,
          failure === 'después de confirmar',
          failure === 'al avisar',
        );
        try {
          const lost = await emitAck<ActionAck>(voter, 'mesa:revancha');
          expect(lost.ok).toBe(false);
          expectPrivateError(lost);
          expect(await emitAck<ActionAck>(voter, 'mesa:revancha')).toEqual({
            ok: true,
          });
          fault.expectPrivate();
        } finally {
          fault.restore();
        }

        const all = await db.select().from(tables);
        const original = all.find((row) => row.code === code)!;
        if (vote === 'primer') {
          expect(all).toHaveLength(1);
          expect(original.rematchVotes).toEqual(['p0']);
          expect(original.newTableId).toBeNull();
          return;
        }
        expect(all).toHaveLength(2);
        expect(await db.select().from(games)).toHaveLength(2);
        const next = all.find((row) => row.code !== code)!;
        expect(original.newTableId).toBe(next.id);
        for (const socket of [sa, sb]) {
          await expect
            .poll(() => states.get(socket)?.rematch.newCode)
            .toBe(next.code);
          const joined = await emitAck<JoinResult>(socket, 'mesa:unirse', {
            code: next.code,
          });
          expect(joined.snapshot?.table.status).toBe('playing');
        }
      } finally {
        sa.disconnect();
        sb.disconnect();
      }
    },
  );

  it('la cola de socket recupera un saludo sin registrar el error privado de la sesión', async () => {
    stack = await createTestStack();
    const ca = await guestCookie(stack, 'Saludo actor');
    const cb = await guestCookie(stack, 'Saludo rival');
    const code = await createTable(stack, ca);
    const sa = await connect(stack.url, ca);
    const sb = await connect(stack.url, cb);
    try {
      await emitAck(sa, 'mesa:unirse', { code });
      await emitAck(sb, 'mesa:unirse', { code });
      const inbox = vi.fn();
      sb.on('mesa:saludo', inbox);
      const log = vi
        .spyOn(console, 'error')
        .mockImplementation(() => undefined);
      const failed = vi
        .spyOn(stack.handle.db, 'select')
        .mockImplementationOnce(() => {
          throw privateDatabaseError();
        });
      try {
        sa.emit('mesa:saludo', { text: '¡Suerte!' });
        await expect.poll(() => log.mock.calls.length).toBe(1);
        sa.emit('mesa:saludo', { text: '¡Buena mano!' });
        await expect
          .poll(() => inbox.mock.calls)
          .toEqual([[{ from: 'Saludo actor', text: '¡Buena mano!' }]]);
        expectPrivateError(log.mock.calls, inbox.mock.calls);
      } finally {
        failed.mockRestore();
        log.mockRestore();
      }
    } finally {
      sa.disconnect();
      sb.disconnect();
    }
  });
});

const privateMarkers = ['sesion-sintetica-privada', 'mano-sintetica-privada'];

function privateDatabaseError() {
  return Object.assign(
    new Error(privateMarkers[0], { cause: new Error(privateMarkers[1]) }),
    {
      code: 'XX000',
      query: privateMarkers[0],
      params: privateMarkers,
      detail: privateMarkers[1],
    },
  );
}

function expectPrivateError(...output: unknown[]) {
  const rendered = inspect(output, { depth: null });
  for (const marker of privateMarkers) expect(rendered).not.toContain(marker);
}

function failNextTransaction(
  stack: TestStack,
  afterCommit = false,
  onNotify = false,
) {
  const db = stack.handle.db;
  const real = db.transaction.bind(db);
  const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  let signal!: () => void;
  const injected = new Promise<void>((resolve) => {
    signal = resolve;
  });
  const transaction = vi
    .spyOn(db, 'transaction')
    .mockImplementationOnce(async (work, config) => {
      if (onNotify) {
        const value = await real(work, config);
        // Guardado y confirmado: falla la consulta de destinatarios del aviso.
        vi.spyOn(db, 'select').mockImplementationOnce(() => {
          signal();
          throw privateDatabaseError();
        });
        return value;
      }
      if (afterCommit) {
        await real(work, config);
        signal();
        throw privateDatabaseError();
      }
      return real(async (tx) => {
        await work(tx);
        signal();
        throw privateDatabaseError();
      }, config);
    });
  return {
    log,
    transaction,
    injected,
    expectPrivate: () => expectPrivateError(log.mock.calls),
    restore() {
      transaction.mockRestore();
      if (vi.isMockFunction(db.select)) vi.mocked(db.select).mockRestore();
      log.mockRestore();
    },
  };
}

describe('C03/C09/C10/C11 · tiempo de equipos', () => {
  async function withTable(
    overrides: Record<string, string>,
    scenario: (stack: TestStack, peers: teams.Peer[]) => Promise<void>,
  ) {
    const stack = await createTestStack(overrides);
    const peers: teams.Peer[] = [];
    try {
      await scenario(stack, peers);
    } finally {
      teams.disconnectPeers(peers);
      await stack.close();
    }
  }

  it('salir desde una pestaña libera la reserva también en la otra y expirar libera el último cupo', () =>
    withTable({ GRACE_SECONDS: '2' }, async (stack, peers) => {
      const host = await teams.guest(stack, 'Reserva online');
      const other = await teams.guest(stack, 'Reserva temporal');
      const code = await teams.teamTable(stack, host, 4);
      const a = await teams.connectPeer(stack, host);
      const b = await teams.connectPeer(stack, other);
      const tab = await teams.connectPeer(stack, other);
      peers.push(a, b, tab);
      await teams.joinPeer(a, code);
      await teams.joinPeer(b, code, 'B');
      await teams.joinPeer(tab, code);
      await teams.leavePeer(b, 'waiting');
      await teams.waitFor(a, (snap) => snap.seats.length === 1);
      const retained = tab.inbox.length;
      expect(
        (
          await teams.ack<JoinResult>(tab.socket, 'mesa:cambiar-equipo', {
            code,
            side: 'A',
          })
        ).ok,
      ).toBe(false);
      expect(tab.inbox).toHaveLength(retained);
      await teams.joinPeer(b, code, 'B');
      b.socket.disconnect();
      await teams.waitFor(
        a,
        (snap) =>
          snap.seats.find(({ seat }) => seat === 'p1')?.online === false,
      );
      await teams.waitFor(a, (snap) => snap.seats.length === 1);
      expect(
        (await teams.dbSeats(stack, code)).map(({ seat }) => seat),
      ).toEqual(['p0']);
      const newArrival = await teams.connectPeer(
        stack,
        await teams.guest(stack, 'Nuevo B'),
      );
      peers.push(newArrival);
      expect((await teams.joinPeer(newArrival, code, 'B')).me.seat).toBe('p1');
      await teams.leavePeer(a, 'waiting');
      await teams.leavePeer(newArrival, 'waiting');
      expect((await teams.dbTable(stack, code)).status).toBe('cancelled');
      expect(await stack.handle.db.select().from(games)).toHaveLength(0);
    }));

  it.each(['vencimiento', 'otra pestaña'] as const)(
    'tras un cambio de equipo y perder la reserva por %s, recuperar exige una nueva elección',
    (loss) =>
      withTable({}, async (stack, peers) => {
        const host = await teams.connectPeer(
          stack,
          await teams.guest(stack, 'Conserva la espera'),
        );
        const other = await teams.connectPeer(
          stack,
          await teams.guest(stack, 'Cambia y vuelve'),
        );
        peers.push(host, other);
        const code = await teams.teamTable(stack, host.identity, 4);
        await teams.joinPeer(host, code);
        expect((await teams.joinPeer(other, code, 'A')).me.side).toBe('A');
        const moved = await teams.ack<JoinResult>(
          other.socket,
          'mesa:cambiar-equipo',
          { code, side: 'B' },
        );
        expect(moved).toMatchObject({
          ok: true,
          snapshot: { me: { side: 'B' } },
        });
        const tab = await teams.connectPeer(stack, other.identity);
        peers.push(tab);
        expect((await teams.joinPeer(tab, code)).me.side).toBe('B');
        if (loss === 'vencimiento') {
          other.socket.disconnect();
          tab.socket.disconnect();
          await teams.waitFor(host, (snap) =>
            snap.seats.some(
              ({ seat, online, reservedUntil }) =>
                seat === 'p1' && !online && reservedUntil !== null,
            ),
          );
          await stack.handle.db
            .update(tableSeats)
            .set({ reservedUntil: new Date(0) })
            .where(eq(tableSeats.userId, other.identity.userId));
        } else {
          expect(
            await teams.ack<ActionAck>(tab.socket, 'mesa:salir-equipo', {
              code,
              phase: 'waiting',
              intent: 'leave',
            }),
          ).toEqual({ ok: true });
        }
        const back = await teams.connectPeer(stack, other.identity);
        peers.push(back);
        const resumed = await teams.ack<JoinResult>(
          back.socket,
          'mesa:unirse',
          { code, v: 2, intent: 'resume' },
        );
        expect(resumed).toMatchObject({ ok: false, code: 'sin_reserva' });
        expect(resumed.snapshot).toBeUndefined();
        const outdated = await teams.ack<JoinResult>(
          back.socket,
          'mesa:unirse',
          { code, v: 2, side: 'A' },
        );
        expect(outdated.ok).toBe(false);
        expect(back.inbox).toEqual([]);
        expect(await teams.dbSeats(stack, code)).toHaveLength(1);
        expect(
          (await teams.getMeta(stack, code, other.identity).expect(200)).body,
        ).toMatchObject({
          seated: false,
          availability: 'open',
          cupos: { A: 1, B: 2 },
        });
        const chosen = await teams.ack<JoinResult>(back.socket, 'mesa:unirse', {
          code,
          v: 2,
          intent: 'enter',
          side: 'B',
        });
        expect(chosen).toMatchObject({
          ok: true,
          snapshot: { me: { side: 'B', seat: 'p1' }, hand: null },
        });
        expect(await teams.dbSeats(stack, code)).toHaveLength(2);
      }),
  );

  it.each(['antes', 'después'] as const)(
    'el reloj de equipos recupera la misma decisión tras un error %s de confirmar',
    (failure) =>
      withTable({ TURN_PLAY_SECONDS: '1' }, async (stack, peers) => {
        const { next } = await teams.playingTable(stack, 4, peers);
        const fault = failNextTransaction(stack, failure === 'después');
        try {
          await fault.injected;
          await expect.poll(() => fault.log.mock.calls.length).toBe(1);
          const resumed = await teams.waitFor(next[1], (snap) => snap.seq >= 1);
          expect(resumed.seq).toBe(1);
          expect(await stack.handle.db.select().from(gameEvents)).toMatchObject(
            [{ seq: 1, server: true, actor: 'p0' }],
          );
          expect(fault.transaction).toHaveBeenCalledTimes(2);
          fault.expectPrivate();
        } finally {
          fault.restore();
        }
      }),
  );

  it('la desconexión de equipos se reconcilia luego de revertir una escritura privada', () =>
    withTable({}, async (stack, peers) => {
      const { next } = await teams.playingTable(stack, 4, peers);
      const fault = failNextTransaction(stack);
      try {
        next[0].socket.disconnect();
        await expect.poll(() => fault.log.mock.calls.length).toBe(1);
        const resumed = await teams.waitFor(
          next[1],
          (snap) => snap.timers?.grace === true,
        );
        expect(resumed.timers).toMatchObject({ seat: 'p0', grace: true });
        expect(resumed.seq).toBe(0);
        expect(await stack.handle.db.select().from(gameEvents)).toEqual([]);
        expect(fault.transaction).toHaveBeenCalledTimes(2);
        fault.expectPrivate();
      } finally {
        fault.restore();
      }
    }));

  it('una salida obsoleta se rechaza antes de que el reloj resuelva la gracia vencida', () =>
    withTable({}, async (stack, peers) => {
      const { code, next } = await teams.playingTable(stack, 4, peers);
      const [actor, watcher] = next;
      actor.socket.disconnect();
      await teams.waitFor(watcher, (snap) => snap.timers?.grace === true);
      const db = stack.handle.db;
      const id = (await teams.dbTable(stack, code)).id;
      const [row] = await db.select().from(games).where(eq(games.tableId, id));
      const state = row.state as { clock: object };
      await db
        .update(games)
        .set({ state: { ...state, clock: { ...state.clock, deadlineAt: 1 } } })
        .where(eq(games.tableId, id));

      const before = watcher.snapshots.length;
      expect(
        await teams.ack<ActionAck>(watcher.socket, 'mesa:salir-equipo', {
          code,
          phase: 'waiting',
          intent: 'leave',
        }),
      ).toMatchObject({ ok: false });
      expect(watcher.snapshots[before]).toMatchObject({
        seq: 0,
        result: null,
        table: { status: 'playing' },
      });
      const result = await teams.waitFor(
        watcher,
        (snap) => snap.result !== null,
      );
      expect(result.result).toMatchObject({
        reason: 'abandono',
        cause: 'gracia',
        bySeat: 'p0',
      });
      expect(
        await db.select().from(gameEvents).where(eq(gameEvents.tableId, id)),
      ).toMatchObject([
        {
          seq: 1,
          actor: 'p0',
          server: true,
          action: { type: 'forfeit', cause: 'gracia' },
        },
      ]);
    }));

  it('con dos ausentes solo el actor consume gracia; una pestaña extra y el regreso ajeno no cambian el plazo', () =>
    withTable({ GRACE_SECONDS: '8' }, async (stack, peers) => {
      const { code, next } = await teams.playingTable(stack, 6, peers);
      const [actor, other, watcher] = next;
      const start = actor.latest();
      const refresh = await teams.connectPeer(stack, actor.identity);
      peers.push(refresh);
      const joined = await teams.joinPeer(refresh, code);
      expect(joined.hand?.myCards).toEqual(start.hand?.myCards);
      expect(joined.timers).toEqual(start.timers);
      actor.socket.disconnect();
      other.socket.disconnect();
      await teams.waitFor(watcher, (snap) =>
        snap.seats.some(({ seat, online }) => seat === 'p1' && !online),
      );
      expect(watcher.latest().timers).toEqual(start.timers);
      refresh.socket.disconnect();
      const grace = await teams.waitFor(
        watcher,
        (snap) => snap.timers?.grace === true,
      );
      expect(grace.timers?.seat).toBe('p0');
      const nonActor = await teams.connectPeer(stack, other.identity);
      peers.push(nonActor);
      expect((await teams.joinPeer(nonActor, code)).timers).toEqual(
        grace.timers,
      );
      const current = await teams.connectPeer(stack, actor.identity);
      peers.push(current);
      const resumed = await teams.joinPeer(current, code);
      expect(resumed.timers?.grace).toBe(false);
      expect(resumed.hand?.myCards).toEqual(joined.hand?.myCards);
      const seats = await teams.dbSeats(stack, code);
      expect(seats.map(({ reconnects }) => reconnects)).toEqual([
        1, 0, 0, 0, 0, 0,
      ]);
      expect(resumed.seq).toBe(start.seq);
    }));

  it('quinta vuelta conserva cartas y sexta cierra una vez con el marcador intacto', () =>
    withTable({ GRACE_SECONDS: '5' }, async (stack, peers) => {
      const { code, next } = await teams.playingTable(stack, 6, peers);
      let current = next[0];
      const witness = next[4];
      const first = current.latest().hand!.myCards;
      for (let count = 1; count <= 6; count++) {
        current.socket.disconnect();
        await teams.waitFor(witness, (snap) => snap.timers?.grace === true);
        current = await teams.connectPeer(stack, current.identity);
        peers.push(current);
        const back = await teams.joinPeer(current, code);
        expect(back.hand?.myCards).toEqual(first);
        expect(back.scores).toEqual({ A: 0, B: 0 });
        expect((await teams.dbSeats(stack, code))[0].reconnects).toBe(count);
        if (count === 5) expect(back.result).toBeNull();
        if (count === 6)
          expect(back.result).toMatchObject({
            reason: 'abandono',
            bySeat: 'p0',
            cause: 'reconexiones',
            winner: 'B',
          });
      }
      const persisted = await stack.handle.db.select().from(gameEvents);
      expect(persisted).toHaveLength(1);
      expect(persisted[0].server).toBe(true);
    }));

  it('gracia vencida conserva los puntos ya anotados y no admite otra transición tardía', () =>
    withTable({ GRACE_SECONDS: '1' }, async (stack, peers) => {
      const { code, next } = await teams.playingTable(stack, 4, peers);
      await teams.send(next[0], { type: 'truco' }, next);
      await teams.send(next[3], { type: 'noQuiero' }, next);
      expect(next[0].latest().scores).toEqual({ A: 1, B: 0 });
      next[1].socket.disconnect();
      await teams.waitFor(next[0], (snap) => snap.timers?.grace === true);
      const end = await teams.waitFor(next[0], (snap) => snap.result !== null);
      expect(end.result).toMatchObject({
        reason: 'abandono',
        cause: 'gracia',
        bySeat: 'p1',
        winner: 'A',
        scores: { A: 1, B: 0 },
      });
      const late = await teams.connectPeer(stack, next[1].identity);
      peers.push(late);
      expect((await teams.joinPeer(late, code)).result).toEqual(end.result);
      expect(
        await teams.ack(
          late.socket,
          'mesa:accion',
          teams.command(late, { type: 'truco' }),
        ),
      ).toMatchObject({ ok: false });
      expect(await stack.handle.db.select().from(gameEvents)).toHaveLength(3);
    }));

  it('vence carta mínima y luego responde no quiero al canto que queda pendiente', () =>
    withTable(
      { TURN_PLAY_SECONDS: '1', TURN_RESPOND_SECONDS: '1' },
      async (stack, peers) => {
        const { next } = await teams.playingTable(stack, 4, peers);
        const p0 = next[0].latest();
        const min = [...p0.hand!.myCards].sort(
          (a, b) => cardWeight(a) - cardWeight(b) || a.rank - b.rank,
        )[0];
        for (const peer of next)
          await teams.waitFor(peer, (snap) => snap.seq >= 1);
        expect(next[0].latest().hand?.plays[0]).toEqual({
          seat: 'p0',
          card: min,
        });
        await teams.send(next[1], { type: 'truco' }, next);
        const refused = await teams.waitFor(next[0], (snap) => snap.seq === 3);
        expect(refused.scores).toEqual({ A: 0, B: 1 });
        expect(refused.lastEvent).toMatchObject({
          kind: 'handEnd',
          reason: 'noQuiero',
          by: 'p2',
        });
        const rows = await stack.handle.db
          .select()
          .from(gameEvents)
          .orderBy(gameEvents.seq);
        expect(rows.slice(0, 3).map(({ server }) => server)).toEqual([
          true,
          false,
          true,
        ]);
      },
    ));

  it('jugada y reloj concurrentes conservan una sola transición de la misma decisión', () =>
    withTable({ TURN_PLAY_SECONDS: '1' }, async (stack, peers) => {
      const { code, next } = await teams.playingTable(stack, 4, peers);
      const first = next[0].latest();
      const action = first.allowed.find((action) => action.type === 'play')!;
      const payload = teams.command(next[0], action);
      const at = first.timers!.deadlineAt;
      await new Promise((resolve) =>
        setTimeout(resolve, Math.max(0, at - Date.now())),
      );
      const reply = await teams.ack<ActionAck>(
        next[0].socket,
        'mesa:accion',
        payload,
      );
      const view = await teams.waitFor(next[1], (snap) => snap.seq >= 1);
      expect(view.seq).toBe(1);
      const id = (await teams.dbTable(stack, code)).id;
      const events = await stack.handle.db
        .select()
        .from(gameEvents)
        .where(eq(gameEvents.tableId, id));
      expect(events).toHaveLength(1);
      expect(events[0].server).toBe(!reply.ok);
      const returned = await teams.connectPeer(stack, next[0].identity);
      peers.push(returned);
      expect((await teams.joinPeer(returned, code)).hand?.plays).toEqual(
        view.hand?.plays,
      );
    }));

  it('reinicia durante un canto en gracia sin renovar el vencimiento, con retirada de altas', async () => {
    const overrides = { GRACE_SECONDS: '12' };
    const stack = await createTestStack(overrides);
    const peers: teams.Peer[] = [];
    let reopened: TestStack | undefined;
    let closed = false;
    try {
      const { code, next } = await teams.playingTable(stack, 6, peers);
      const host = next[0];
      const pie = next[5];
      await teams.send(host, { type: 'truco' }, next);
      const before = pie.latest();
      pie.socket.disconnect();
      const grace = await teams.waitFor(
        host,
        (snap) => snap.timers?.grace === true,
      );
      const outsider = await teams.guest(stack, 'Cliente desactualizado');
      await setFlag(stack.handle.db, 'team_tables', false, null);
      await stack.close();
      closed = true;

      reopened = await createTestStack(overrides, false);
      const old = await teams.connectPeer(reopened, outsider);
      peers.push(old);
      expect(
        await teams.ack<JoinResult>(old.socket, 'mesa:unirse', { code }),
      ).toMatchObject({ ok: false, error: expect.stringContaining('Recargá') });
      await teams
        .createOnline(reopened, outsider, { capacity: 6, side: 'A' })
        .expect(503);
      const reopenedHost = await teams.connectPeer(reopened, host.identity);
      const reopenedPie = await teams.connectPeer(reopened, pie.identity);
      peers.push(reopenedHost, reopenedPie);
      expect((await teams.joinPeer(reopenedHost, code)).timers).toEqual(
        grace.timers,
      );
      const after = await teams.joinPeer(reopenedPie, code);
      expect(after.seq).toBe(before.seq);
      expect(after.hand?.myCards).toEqual(before.hand?.myCards);
      expect(after.hand?.pending).toEqual(before.hand?.pending);
      expect(after.timers?.grace).toBe(false);
      expect(after.rematch.votes).toEqual([]);
      await teams.send(reopenedPie, { type: 'quiero' }, [
        reopenedHost,
        reopenedPie,
      ]);
    } finally {
      teams.disconnectPeers(peers);
      if (!closed) await stack.close();
      await reopened?.close();
    }
  });
});

it('C12 · vence una reserva de revancha y cancela la mesa nueva sin repartir', async () => {
  const stack = await createTestStack({ GRACE_SECONDS: '2' });
  const peers: teams.Peer[] = [];
  try {
    const { code, next } = await teams.playingTable(stack, 4, peers);
    await teams.leavePeer(next[0], 'playing');
    await teams.waitFor(next[1], (snap) => snap.result !== null);
    await teams.joinPeer(next[0], code);
    await Promise.all(
      next.map((peer) => teams.ack(peer.socket, 'mesa:revancha')),
    );
    const agreed = await teams.waitFor(
      next[0],
      (snap) => snap.rematch.newCode !== null,
    );
    const newCode = agreed.rematch.newCode!;
    const waiting = await teams.joinPeer(next[0], newCode);
    expect(waiting.table.status).toBe('waiting');
    expect(waiting.table.reserved).toBe(true);
    const end = await teams.waitFor(
      next[0],
      (snap) => snap.table.status === 'cancelled',
    );
    expect(end.hand).toBeNull();
    expect(end.result).toBeNull();
    expect(await stack.handle.db.select().from(games)).toHaveLength(1);
    expect((await teams.dbTable(stack, code)).newTableId).toBe(
      (await teams.dbTable(stack, newCode)).id,
    );
  } finally {
    teams.disconnectPeers(peers);
    await stack.close();
  }
});
