import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { ActionAck, JoinResult, MatchSnapshot } from '@limfosan/shared';
import { ioClient, request, type ClientSocket } from './helpers.js';
import { createTestStack, type TestStack } from './helpers.js';
import { cardWeight } from '@limfosan/juego-truco';
import { eq } from 'drizzle-orm';
import { gameEvents, games } from '../src/db/index.js';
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
      expect(match.turnTimer).not.toBeNull();

      await stack.manager.shutdown();
      await stack.manager.socketLeft(id, actor.userId, socketId);

      expect(match.turnTimer).toBeNull();
      expect(match.graceTimer).toBeNull();
    } finally {
      sa.disconnect();
      sb.disconnect();
    }
  });
});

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
      await teams.ack(b.socket, 'mesa:salir');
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
      await teams.ack(a.socket, 'mesa:salir');
      await teams.ack(newArrival.socket, 'mesa:salir');
      expect((await teams.dbTable(stack, code)).status).toBe('cancelled');
      expect(await stack.handle.db.select().from(games)).toHaveLength(0);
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
    await teams.ack(next[0].socket, 'mesa:salir');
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
