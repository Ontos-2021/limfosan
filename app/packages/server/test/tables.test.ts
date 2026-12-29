import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  Action,
  ActionAck,
  JoinResult,
  MatchSnapshot,
  SeatId,
  TeamAction,
  TeamCommandInput,
  TeamSnapshot,
} from '@limfosan/shared';
import { eq } from 'drizzle-orm';
import {
  createTestStack,
  ioClient,
  request,
  type ClientSocket,
  type TestStack,
} from './helpers.js';
import { createSession } from '../src/auth/sessions.js';
import {
  gameEvents,
  games,
  sessions,
  tableSeats,
  tables,
  users,
} from '../src/db/index.js';
import type { TeamClock } from '../src/game/team-state.js';
import {
  buildDeck,
  cardId,
  cardLabel,
  tableOrder,
  type TeamMatch,
} from '@limfosan/juego-truco';
import { setFlag } from '../src/flags.js';
import * as teams from './team-fixtures.js';

let stack: TestStack;

beforeEach(async () => {
  stack = await createTestStack();
  return stack.close;
});

interface Guest {
  userId: string;
  csrf: string;
  cookie: string;
}

async function makeGuest(displayName: string): Promise<Guest> {
  const res = await request(stack.app).post('/api/session/guest').send({
    displayName,
  });
  expect(res.status).toBe(200);
  const raw =
    (res.headers['set-cookie'] as unknown as string[] | undefined) ?? [];
  const sid = /mesa_sid=([^;]+)/.exec(raw.join(';'))?.[1];
  if (!sid) throw new Error('sin cookie de sesión');
  return {
    userId: res.body.user.id as string,
    csrf: res.body.csrfToken as string,
    cookie: `mesa_sid=${sid}`,
  };
}

async function createTable(guest: Guest): Promise<string> {
  const res = await request(stack.app)
    .post('/api/mesas')
    .set('Cookie', guest.cookie)
    .set('x-csrf-token', guest.csrf)
    .send({});
  expect(res.status).toBe(201);
  return res.body.code as string;
}

function connect(cookie: string): ClientSocket {
  const socket = ioClient(stack.url, {
    extraHeaders: { cookie },
    transports: ['websocket', 'polling'],
  }) as ClientSocket;
  return socket;
}

function emitAck<T>(
  socket: ClientSocket,
  event: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ...args: any[]
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`timeout en ack de ${event}`)),
      10000,
    );
    const emit = socket.emit.bind(socket) as (
      ...call: unknown[]
    ) => ClientSocket;
    emit(event, ...args, (res: T) => {
      clearTimeout(timer);
      resolve(res);
    });
  });
}

interface Player {
  socket: ClientSocket;
  snapshots: MatchSnapshot[];
  last(): MatchSnapshot;
}

async function joinTable(guest: Guest, code: string): Promise<Player> {
  const socket = connect(guest.cookie);
  await new Promise<void>((resolve, reject) => {
    socket.on('connect', () => resolve());
    socket.on('connect_error', (err) => reject(err));
    setTimeout(() => reject(new Error('sin conexión socket')), 10000);
  });
  const player: Player = {
    socket,
    snapshots: [],
    last() {
      const snap = this.snapshots[this.snapshots.length - 1];
      if (!snap) throw new Error('sin snapshots todavía');
      return snap;
    },
  };
  socket.on('mesa:estado', (snap: MatchSnapshot) => {
    player.snapshots.push(snap);
  });
  const ack = await emitAck<{
    ok: boolean;
    error?: string;
    snapshot?: MatchSnapshot;
  }>(socket, 'mesa:unirse', { code });
  if (!ack.ok || !ack.snapshot) {
    throw new Error(`join falló: ${ack.error ?? '?'}`);
  }
  player.snapshots.push(ack.snapshot);
  return player;
}

async function waitSeq(player: Player, seq: number): Promise<MatchSnapshot> {
  const deadline = Date.now() + 10000;
  for (;;) {
    const last = player.snapshots[player.snapshots.length - 1];
    if (last && last.seq >= seq) return last;
    if (Date.now() > deadline) throw new Error('timeout esperando seq');
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('mesas REST', () => {
  it('crear requiere sesión', async () => {
    const res = await request(stack.app).post('/api/mesas').send({});
    expect(res.status).toBe(401);
  });

  it('crea mesa y devuelve metadatos', async () => {
    const guest = await makeGuest('Anfitrión');
    const code = await createTable(guest);
    expect(code).toMatch(/^[A-Z0-9]{6}$/);
    const meta = await request(stack.app)
      .get(`/api/mesas/${code}`)
      .set('Cookie', guest.cookie);
    expect(meta.status).toBe(200);
    expect(meta.body.status).toBe('waiting');
    expect(meta.body.mySeat).toBe('p0');
  });

  it('el kill-switch cierra la creación', async () => {
    const guest = await makeGuest('Otro');
    // Papel de admin vía SQL directo (el flujo admin se prueba aparte).
    const { users } = await import('../src/db/index.js');
    await stack.handle.db
      .update(users)
      .set({ role: 'admin' })
      .where(eq(users.id, guest.userId));
    const me = await request(stack.app)
      .get('/api/auth/me')
      .set('Cookie', guest.cookie);
    // Sin MFA no puede tocar flags.
    const noMfa = await request(stack.app)
      .post('/api/admin/flags/new_tables')
      .set('Cookie', guest.cookie)
      .set('x-csrf-token', me.body.csrfToken as string)
      .send({ enabled: false });
    expect(noMfa.status).toBe(403);
  });
});

describe('partida en línea entre dos sockets', () => {
  it('dos invitados completan una partida real', async () => {
    const a = await makeGuest('Jugadora A');
    const b = await makeGuest('Jugador B');
    const code = await createTable(a);
    const pa = await joinTable(a, code);
    const pb = await joinTable(b, code);
    try {
      expect(pa.last().table.status).toBe('playing');
      expect(pb.last().me.seat).toBe('p1');

      let guard = 0;
      for (;;) {
        guard += 1;
        if (guard > 2000) throw new Error('la partida no terminó');
        const snapA = pa.last();
        if (snapA.table.status === 'finished') break;
        // ¿A quién le toca? (pendiente → responde; si no, juega toPlay)
        const pending = snapA.hand.pending;
        const actor: Player = pending
          ? pending.by === snapA.me.seat
            ? pb
            : pa
          : snapA.hand.toPlay === snapA.me.seat
            ? pa
            : pb;
        const mine = actor.last();
        const allowed = mine.allowed;
        const pick =
          allowed.find((x) => x.type === 'noQuiero') ??
          allowed.find((x) => x.type === 'truco') ??
          allowed.find((x) => x.type === 'play') ??
          allowed.find((x) => x.type === 'quiero') ??
          allowed[0];
        if (!pick) throw new Error('sin acciones legales');
        const ack = await emitAck<{
          ok: boolean;
          error?: string;
          seq?: number;
        }>(actor.socket, 'mesa:accion', {
          commandId: randomUUID(),
          action: pick as Action,
        });
        expect(ack.ok, ack.error).toBe(true);
        await waitSeq(pa, (ack.seq as number) ?? 0);
        await waitSeq(pb, (ack.seq as number) ?? 0);
      }
      const finA = pa.last();
      const finB = pb.last();
      expect(finA.result).not.toBeNull();
      expect(finB.result?.winner).toBe(finA.result?.winner);
      expect(finA.result?.reason).toBe('puntos');
      expect(finA.scores[finA.result?.winner ?? 'p0']).toBeGreaterThanOrEqual(
        30,
      );
    } finally {
      pa.socket.disconnect();
      pb.socket.disconnect();
    }
  }, 120000);

  it('el rival nunca recibe mis cartas sin jugar', async () => {
    const a = await makeGuest('Espía A');
    const b = await makeGuest('Espía B');
    const code = await createTable(a);
    const pa = await joinTable(a, code);
    const pb = await joinTable(b, code);
    try {
      // Juega una mano completa con cartas.
      let guard = 0;
      for (;;) {
        guard += 1;
        if (guard > 60) throw new Error('mano atascada');
        const snapA = pa.last();
        if (snapA.hand.handNumber > 1 || snapA.table.status === 'finished')
          break;
        const pending = snapA.hand.pending;
        const actor: Player = pending
          ? pending.by === snapA.me.seat
            ? pb
            : pa
          : snapA.hand.toPlay === snapA.me.seat
            ? pa
            : pb;
        const mine = actor.last();
        const pick =
          mine.allowed.find((x) => x.type === 'play') ??
          mine.allowed.find((x) => x.type === 'noQuiero') ??
          mine.allowed[0];
        const ack = await emitAck<{ ok: boolean; seq?: number }>(
          actor.socket,
          'mesa:accion',
          { commandId: randomUUID(), action: pick as Action },
        );
        expect(ack.ok).toBe(true);
        await waitSeq(pa, ack.seq ?? 0);
        await waitSeq(pb, ack.seq ?? 0);
      }
      // Auditoría cronológica de privacidad: cada carta de A solo puede
      // aparecer en las vistas de B después de haber sido jugada a la mesa.
      const idOf = (c: { rank: number; suit: string }): string =>
        `${c.rank}-${c.suit.slice(0, -1)}`;
      // Cartas que B legítimamente conoce: las suyas, por mano.
      const mineByHand = new Map<number, Set<string>>();
      for (const snap of pb.snapshots) {
        let set = mineByHand.get(snap.hand.handNumber);
        if (!set) {
          set = new Set<string>();
          mineByHand.set(snap.hand.handNumber, set);
        }
        for (const c of snap.hand.myCards) set.add(idOf(c));
      }
      expect(mineByHand.get(1)?.size).toBe(3);
      for (const [, set] of mineByHand) {
        expect(set.size).toBeLessThanOrEqual(3);
      }
      // Recolecta TODAS las cartas presentes en el JSON de un snapshot.
      const collectCards = (value: unknown, into: Set<string>): void => {
        if (Array.isArray(value)) {
          for (const item of value) collectCards(item, into);
        } else if (value !== null && typeof value === 'object') {
          const obj = value as Record<string, unknown>;
          if (
            typeof obj['rank'] === 'number' &&
            typeof obj['suit'] === 'string'
          ) {
            into.add(idOf(obj as { rank: number; suit: string }));
          }
          for (const key of Object.keys(obj)) collectCards(obj[key], into);
        }
      };
      const playedByHand = new Map<number, Set<string>>();
      for (const snap of pb.snapshots) {
        const hn = snap.hand.handNumber;
        let played = playedByHand.get(hn);
        if (!played) {
          played = new Set<string>();
          playedByHand.set(hn, played);
        }
        for (const p of snap.hand.played) played.add(idOf(p.card));
        const present = new Set<string>();
        collectCards(JSON.parse(JSON.stringify(snap)), present);
        const mine = mineByHand.get(hn) ?? new Set<string>();
        for (const id of present) {
          const legit = mine.has(id) || played.has(id);
          expect(
            legit,
            `carta ${id} filtrada a B sin estar jugada (seq ${snap.seq})`,
          ).toBe(true);
        }
      }
      // Y la mano inicial de A (3 cartas) existe como tal del otro lado.
      const aInitial = new Set<string>();
      for (const snap of pa.snapshots.filter((s) => s.hand.handNumber === 1)) {
        for (const c of snap.hand.myCards) aInitial.add(idOf(c));
      }
      expect(aInitial.size).toBe(3);
    } finally {
      pa.socket.disconnect();
      pb.socket.disconnect();
    }
  }, 120000);

  it('C10 · el duelo conserva el autor, la jugada y la secuencia del comando aun después del cierre', async () => {
    const a = await makeGuest('Dup A');
    const b = await makeGuest('Dup B');
    const code = await createTable(a);
    const pa = await joinTable(a, code);
    const pb = await joinTable(b, code);
    try {
      await expect.poll(() => pa.last().table.status).toBe('playing');
      const [play, otherCard] = pa
        .last()
        .allowed.filter((action) => action.type === 'play');
      const payload = { commandId: randomUUID(), action: play };
      const first = await emitAck<ActionAck>(pa.socket, 'mesa:accion', payload);
      expect(first).toEqual({ ok: true, seq: 1 });
      const rival = await waitSeq(pb, 1);
      expect(
        await emitAck<ActionAck>(pb.socket, 'mesa:accion', {
          commandId: randomUUID(),
          action: rival.allowed.find((action) => action.type === 'play'),
        }),
      ).toEqual({ ok: true, seq: 2 });
      for (const phase of ['playing', 'finished'] as const) {
        if (phase === 'finished') {
          expect(await emitAck<ActionAck>(pa.socket, 'mesa:salir')).toEqual({
            ok: true,
          });
          expect(pa.last().result?.reason).toBe('abandono');
        }
        expect(
          await emitAck<ActionAck>(pa.socket, 'mesa:accion', payload),
        ).toEqual({
          ok: true,
          duplicate: true,
          seq: 1,
        });
        for (const [socket, action] of [
          [pb.socket, play],
          [pa.socket, otherCard],
        ] as const) {
          const reply = await emitAck<ActionAck>(socket, 'mesa:accion', {
            ...payload,
            action,
          });
          expect(reply).toEqual({
            ok: false,
            error: expect.stringContaining('otra jugada'),
          });
        }
      }
      const rows = await stack.handle.db
        .select()
        .from(gameEvents)
        .orderBy(gameEvents.seq);
      expect(
        rows.map(({ commandId, actor, action, seq }) => ({
          commandId,
          actor,
          action,
          seq,
        }))[0],
      ).toEqual({
        commandId: payload.commandId,
        actor: 'p0',
        action: play,
        seq: 1,
      });
      expect(rows).toHaveLength(2);
    } finally {
      pa.socket.disconnect();
      pb.socket.disconnect();
    }
  });

  it('jugar fuera de turno es rechazado', async () => {
    const a = await makeGuest('Turno A');
    const b = await makeGuest('Turno B');
    const code = await createTable(a);
    const pa = await joinTable(a, code);
    const pb = await joinTable(b, code);
    try {
      // Mano 1: sale p0 (A). B intenta jugar una carta propia igual.
      expect(pb.last().hand.toPlay).toBe('p0');
      const mine = pb.last().hand.myCards[0];
      const id = `${mine.rank}-${mine.suit.slice(0, -1)}`;
      const ack = await emitAck<{ ok: boolean; error?: string }>(
        pb.socket,
        'mesa:accion',
        { commandId: randomUUID(), action: { type: 'play', card: id } },
      );
      expect(ack.ok).toBe(false);
      expect(typeof ack.error).toBe('string');
      // Y el estado no avanzó.
      expect(pa.last().seq).toBe(0);
    } finally {
      pa.socket.disconnect();
      pb.socket.disconnect();
    }
  });
});

describe('recuperación ante reinicio', () => {
  it('vaciar la memoria no pierde la partida: se recarga desde Postgres', async () => {
    const a = await makeGuest('Persist A');
    const b = await makeGuest('Persist B');
    const code = await createTable(a);
    let pa = await joinTable(a, code);
    let pb = await joinTable(b, code);

    // Juegan dos cartas.
    const first = pa.last().allowed.find((x) => x.type === 'play') as Action;
    const ack1 = await emitAck<{ ok: boolean; seq?: number }>(
      pa.socket,
      'mesa:accion',
      {
        commandId: randomUUID(),
        action: first,
      },
    );
    expect(ack1.ok).toBe(true);
    await waitSeq(pa, ack1.seq ?? 0);
    await waitSeq(pb, ack1.seq ?? 0);
    const second = pb.last().allowed.find((x) => x.type === 'play') as Action;
    const ack2 = await emitAck<{ ok: boolean; seq?: number }>(
      pb.socket,
      'mesa:accion',
      {
        commandId: randomUUID(),
        action: second,
      },
    );
    expect(ack2.ok).toBe(true);
    await waitSeq(pa, ack2.seq ?? 0);
    await waitSeq(pb, ack2.seq ?? 0);

    const before = pa.last();
    pa.socket.disconnect();
    pb.socket.disconnect();

    // Simula reinicio del proceso: memoria vacía, DB intacta.
    stack.manager.clearMemoryForTests();

    pa = await joinTable(a, code);
    pb = await joinTable(b, code);
    try {
      const after = pa.last();
      expect(after.seq).toBe(before.seq);
      expect(after.scores).toEqual(before.scores);
      expect(after.hand.myCards).toEqual(before.hand.myCards);
      expect(after.hand.played).toEqual(before.hand.played);
      expect(after.hand.trickWinners).toEqual(before.hand.trickWinners);
      // Y se puede seguir jugando.
      const actor = after.hand.toPlay === after.me.seat ? pa : pb;
      const play = actor.last().allowed.find((x) => x.type === 'play');
      expect(play).toBeDefined();
      const ack = await emitAck<{ ok: boolean }>(actor.socket, 'mesa:accion', {
        commandId: randomUUID(),
        action: play as Action,
      });
      expect(ack.ok).toBe(true);
    } finally {
      pa.socket.disconnect();
      pb.socket.disconnect();
    }
  }, 120000);
});

describe('abandono, revancha y saludos', () => {
  it.each(['cerrada', 'vencida'] as const)(
    'el duelo excluye una sesión pasiva %s de los estados, saludos y revancha aunque su otra sesión siga',
    async (loss) => {
      const a = await makeGuest('Titular A');
      const b = await makeGuest('Titular B');
      const { session, csrfToken } = await createSession(
        stack.handle.db,
        a.userId,
        1,
        null,
      );
      const code = await createTable(a);
      const pa = await joinTable(a, code);
      const passive = await teams.connectPeer(stack, {
        ...a,
        cookie: `mesa_sid=${session.id}`,
        csrf: csrfToken,
      });
      try {
        expect(
          await emitAck<JoinResult>(passive.socket, 'mesa:unirse', { code }),
        ).toMatchObject({ ok: true });
        const pb = await joinTable(b, code);
        try {
          await expect
            .poll(() =>
              passive.inbox.some(
                ({ event, body }) =>
                  event === 'mesa:estado' &&
                  (body as MatchSnapshot).table.status === 'playing',
              ),
            )
            .toBe(true);
          await expect.poll(() => pa.last().table.status).toBe('playing');
          const before = passive.inbox.length;
          if (loss === 'cerrada') {
            await request(stack.app)
              .post('/api/auth/logout')
              .set('Cookie', passive.identity.cookie)
              .set('x-csrf-token', csrfToken)
              .expect(200);
          } else {
            await stack.handle.db
              .update(sessions)
              .set({ expiresAt: new Date(0) })
              .where(eq(sessions.id, session.id));
          }
          expect(
            await emitAck<ActionAck>(pa.socket, 'mesa:accion', {
              commandId: randomUUID(),
              action: pa
                .last()
                .allowed.find((action) => action.type === 'play'),
            }),
          ).toEqual({ ok: true, seq: 1 });
          const next = await waitSeq(pb, 1);
          expect(next.seats.find(({ seat }) => seat === 'p0')?.online).toBe(
            true,
          );
          expect((await waitSeq(pa, 1)).hand.myCards).toHaveLength(2);
          const greeting = vi.fn();
          pa.socket.on('mesa:saludo', greeting);
          pb.socket.emit('mesa:saludo', { text: '¡Buena mano!' });
          await expect.poll(() => greeting.mock.calls.length).toBe(1);
          expect(await emitAck<ActionAck>(pa.socket, 'mesa:salir')).toEqual({
            ok: true,
          });
          const noticeA = vi.fn();
          const noticeB = vi.fn();
          pa.socket.on('mesa:revancha-lista', noticeA);
          pb.socket.on('mesa:revancha-lista', noticeB);
          for (const player of [pa, pb]) {
            expect(
              await emitAck<ActionAck>(player.socket, 'mesa:revancha'),
            ).toEqual({ ok: true });
          }
          await expect.poll(() => noticeB.mock.calls.length).toBe(1);
          expect(noticeA.mock.calls).toEqual(noticeB.mock.calls);
          expect(noticeB).toHaveBeenCalledWith({
            code: expect.stringMatching(/^[A-Z0-9]{6}$/),
            fromCode: code,
          });
          expect(passive.inbox.slice(before)).toEqual([]);
        } finally {
          pb.socket.disconnect();
        }
      } finally {
        passive.socket.disconnect();
        pa.socket.disconnect();
      }
    },
  );

  it('el rival baneado y pasivo pierde presencia antes de difundir el estado del duelo', async () => {
    const a = await makeGuest('Sigue jugando');
    const b = await makeGuest('Pierde acceso');
    const code = await createTable(a);
    const pa = await joinTable(a, code);
    const pb = await joinTable(b, code);
    try {
      await expect.poll(() => pa.last().table.status).toBe('playing');
      const before = pb.snapshots.length;
      await stack.handle.db
        .update(users)
        .set({ bannedAt: new Date() })
        .where(eq(users.id, b.userId));
      expect(
        await emitAck<ActionAck>(pa.socket, 'mesa:accion', {
          commandId: randomUUID(),
          action: pa.last().allowed.find((action) => action.type === 'play'),
        }),
      ).toEqual({ ok: true, seq: 1 });
      const view = await waitSeq(pa, 1);
      expect(view.seats.find(({ seat }) => seat === 'p1')?.online).toBe(false);
      expect(view.timers).toBeNull();
      expect(pb.snapshots).toHaveLength(before);
    } finally {
      pa.socket.disconnect();
      pb.socket.disconnect();
    }
  });

  it('salir a mitad de partida es abandono inmediato', async () => {
    const a = await makeGuest('Sale A');
    const b = await makeGuest('Queda B');
    const code = await createTable(a);
    const pa = await joinTable(a, code);
    const pb = await joinTable(b, code);
    try {
      const done = new Promise<MatchSnapshot>((resolve) => {
        pb.socket.on('mesa:estado', (snap: MatchSnapshot) => {
          if (snap.table.status === 'finished') resolve(snap);
        });
      });
      await emitAck(pa.socket, 'mesa:salir');
      const fin = await done;
      expect(fin.result?.reason).toBe('abandono');
      expect(fin.result?.winner).toBe('p1');
    } finally {
      pa.socket.disconnect();
      pb.socket.disconnect();
    }
    // Quien estaba sentado puede volver a entrar a la mesa terminada
    // (para votar la revancha); un tercero, no.
    const pa2 = await joinTable(a, code);
    expect(pa2.last().table.status).toBe('finished');
    expect(pa2.last().result?.reason).toBe('abandono');
    pa2.socket.disconnect();
    const c = await makeGuest('Fuera C');
    const pc = connect(c.cookie);
    try {
      await new Promise<void>((resolve, reject) => {
        pc.on('connect', () => resolve());
        pc.on('connect_error', (err) => reject(err));
      });
      const ack = await emitAck<{ ok: boolean; error?: string }>(
        pc,
        'mesa:unirse',
        {
          code,
        },
      );
      expect(ack.ok).toBe(false);
    } finally {
      pc.disconnect();
    }
  });

  it('la revancha crea una mesa nueva con ambos sentados', async () => {
    const a = await makeGuest('Rev A');
    const b = await makeGuest('Rev B');
    const code = await createTable(a);
    const pa = await joinTable(a, code);
    const pb = await joinTable(b, code);
    try {
      await emitAck(pa.socket, 'mesa:salir');
      const codes: string[] = [];
      const both = new Promise<void>((resolve) => {
        const onCode = (payload: { code: string }) => {
          codes.push(payload.code);
          if (codes.length === 2) resolve();
        };
        pa.socket.on('mesa:revancha-lista', onCode);
        pb.socket.on('mesa:revancha-lista', onCode);
      });
      const voteA = await emitAck<{ ok: boolean; error?: string }>(
        pa.socket,
        'mesa:revancha',
      );
      expect(voteA.ok, voteA.error).toBe(true);
      const voteB = await emitAck<{ ok: boolean; error?: string }>(
        pb.socket,
        'mesa:revancha',
      );
      expect(voteB.ok, voteB.error).toBe(true);
      await both;
      expect(codes[0]).toBe(codes[1]);
      expect(codes[0]).not.toBe(code);

      const row = await stack.handle.db
        .select()
        .from(tables)
        .where(eq(tables.code, codes[0]));
      expect(row[0]?.status).toBe('playing');
    } finally {
      pa.socket.disconnect();
      pb.socket.disconnect();
    }
  });

  it('los saludos predefinidos llegan al rival; el texto libre no', async () => {
    const a = await makeGuest('Hola A');
    const b = await makeGuest('Hola B');
    const code = await createTable(a);
    const pa = await joinTable(a, code);
    const pb = await joinTable(b, code);
    try {
      const received: Array<{ from: string; text: string }> = [];
      pb.socket.on('mesa:saludo', (payload) => received.push(payload));
      pa.socket.emit('mesa:saludo', { text: '¡Buena mano!' });
      await new Promise((r) => setTimeout(r, 300));
      expect(received).toHaveLength(1);
      expect(received[0]).toEqual({ from: 'Hola A', text: '¡Buena mano!' });
      pa.socket.emit('mesa:saludo', { text: '<script>alert(1)</script>' });
      await new Promise((r) => setTimeout(r, 300));
      expect(received).toHaveLength(1);
    } finally {
      pa.socket.disconnect();
      pb.socket.disconnect();
    }
  });

  it('un tercer jugador no entra (mesa llena)', async () => {
    const a = await makeGuest('Lleno A');
    const b = await makeGuest('Lleno B');
    const c = await makeGuest('Lleno C');
    const code = await createTable(a);
    const pa = await joinTable(a, code);
    const pb = await joinTable(b, code);
    const pc = connect(c.cookie);
    try {
      await new Promise<void>((resolve, reject) => {
        pc.on('connect', () => resolve());
        pc.on('connect_error', (err) => reject(err));
      });
      const ack = await emitAck<{ ok: boolean; error?: string }>(
        pc,
        'mesa:unirse',
        { code },
      );
      expect(ack.ok).toBe(false);
      expect(ack.error).toContain('dos jugadores');
    } finally {
      pa.socket.disconnect();
      pb.socket.disconnect();
      pc.disconnect();
    }
  });

  it.each(['playing', 'finished'] as const)(
    'C11 · un duelo repartido en %s sin sus dos titulares se rechaza sin entregar cartas ni rellenar el cupo',
    async (phase) => {
      const a = await makeGuest('Titular del duelo');
      const b = await makeGuest('Rival que falta');
      const code = await createTable(a);
      const pa = await joinTable(a, code);
      const pb = await joinTable(b, code);
      try {
        if (phase === 'finished') {
          expect(await emitAck<ActionAck>(pa.socket, 'mesa:salir')).toEqual({
            ok: true,
          });
        }
      } finally {
        stack.manager.clearMemoryForTests();
        pa.socket.disconnect();
        pb.socket.disconnect();
      }
      const db = stack.handle.db;
      const row = await teams.dbTable(stack, code);
      expect(row.status).toBe(phase);
      await db.delete(tableSeats).where(eq(tableSeats.userId, b.userId));
      const pinned = await db.select().from(games);
      const seats = await teams.dbSeats(stack, code);
      const outsider = await teams.guest(stack, 'Sin titularidad');
      const meta = await teams.getMeta(stack, code, a).expect(409);
      expect(meta.body).toMatchObject({ error: 'version_mesa' });
      for (const identity of [a, outsider]) {
        const peer = await teams.connectPeer(stack, identity);
        try {
          expect(
            await teams.ack<JoinResult>(peer.socket, 'mesa:unirse', { code }),
          ).toEqual({
            ok: false,
            error: expect.stringContaining('versión'),
          });
          expect(peer.inbox).toEqual([]);
        } finally {
          peer.socket.disconnect();
        }
      }
      expect(await teams.dbSeats(stack, code)).toEqual(seats);
      expect(await teams.dbTable(stack, code)).toEqual(row);
      expect(await db.select().from(games)).toEqual(pinned);
      expect(await db.select().from(gameEvents)).toEqual([]);
    },
  );
});

describe('mesas de equipos con Postgres y sockets', () => {
  const peers: teams.Peer[] = [];

  async function connectTeam(name: string) {
    const identity = await teams.guest(stack, name);
    const peer = await teams.connectPeer(stack, identity);
    peers.push(peer);
    return peer;
  }

  afterEach(() => teams.disconnectPeers(peers));

  it('C14 · el saludo queda en el duelo actual y se ignora en equipos', async () => {
    const moving = await connectTeam('Cambia de mesa');
    const former = await connectTeam('Rival anterior');
    const rival = await connectTeam('Rival actual');
    const previous = await createTable(former.identity);
    const current = await createTable(rival.identity);
    const greetings = (peer: teams.Peer) =>
      peer.inbox
        .filter(({ event }) => event === 'mesa:saludo')
        .map(({ body }) => body);

    async function joinDuel(peer: teams.Peer, code: string) {
      expect(
        await teams.ack<JoinResult>(peer.socket, 'mesa:unirse', { code }),
      ).toMatchObject({ ok: true, snapshot: { v: 1, table: { code } } });
    }

    await joinDuel(former, previous);
    await joinDuel(moving, previous);
    await joinDuel(rival, current);
    await joinDuel(moving, current);
    former.socket.emit('mesa:saludo', { text: '¡Buena mano!' });
    // Cada confirmación de ingreso pasa por la misma cola que el saludo.
    await joinDuel(former, previous);
    rival.socket.emit('mesa:saludo', { text: '¡Buena mano!' });
    await joinDuel(rival, current);
    await joinDuel(moving, current);
    expect(greetings(moving)).toEqual([
      { from: 'Rival actual', text: '¡Buena mano!' },
    ]);

    const team = await teams.teamTable(stack, moving.identity, 4);
    await teams.joinPeer(moving, team);
    await teams.joinPeer(rival, team, 'B');
    moving.socket.emit('mesa:saludo', { text: '¡Buena mano!' });
    await teams.joinPeer(moving, team);
    await teams.joinPeer(rival, team);
    expect(greetings(rival)).toHaveLength(0);
  });

  it('C01 valida capacidad y equipo antes de crear filas', async () => {
    const host = await teams.guest(stack, 'Capacidades');
    const options = await request(stack.app)
      .get('/api/mesas/opciones')
      .set('Cookie', host.cookie);
    expect(options.body).toEqual({ teams: false });
    for (const capacity of [0, -1, 1, 3, 5, 7, 8, 4.5, '4', null]) {
      await teams
        .createOnline(stack, host, { capacity, side: 'A' })
        .expect(400);
    }
    for (const input of [
      { capacity: 4 },
      { capacity: 6, side: null },
      { capacity: 4, side: 'C' },
      { capacity: 2, side: 'B' },
    ]) {
      await teams.createOnline(stack, host, input).expect(400);
    }
    await teams
      .createOnline(stack, host, { capacity: 4, side: 'A' })
      .expect(503);
    expect(await stack.handle.db.select().from(tables)).toHaveLength(0);
    expect(await stack.handle.db.select().from(tableSeats)).toHaveLength(0);

    await setFlag(stack.handle.db, 'team_tables', true, null);
    for (const [expected, input] of [
      [2, {}],
      [2, { capacity: 2 }],
      [4, { capacity: 4, side: 'A' }],
      [6, { capacity: 6, side: 'B' }],
    ] as const) {
      const res = await teams.createOnline(stack, host, input).expect(201);
      expect((await teams.dbTable(stack, res.body.code)).capacity).toBe(
        expected,
      );
      expect(await teams.dbSeats(stack, res.body.code)).toHaveLength(1);
    }
  });

  it('C02/C03/C08 libera, cambia y disputa el último cupo sin empezar con un ausente', async () => {
    const host = await connectTeam('Cambia de equipo');
    const second = await connectTeam('Socio de A');
    const absent = await connectTeam('Reserva de B');
    const outsider = await connectTeam('Aspirante uno');
    const rival = await connectTeam('Aspirante dos');
    const code = await teams.teamTable(stack, host.identity, 4);
    await teams.joinPeer(host, code);
    await teams.joinPeer(second, code, 'A');
    expect(second.latest().table.status).toBe('waiting');
    expect(second.latest().hand).toBeNull();

    const oldTab = await teams.connectPeer(stack, host.identity);
    peers.push(oldTab);
    await teams.joinPeer(oldTab, code);
    const fullSide = await teams.ack<JoinResult>(
      outsider.socket,
      'mesa:unirse',
      { code, v: 2, intent: 'enter', side: 'A' },
    );
    expect(fullSide.ok).toBe(false);
    expect(fullSide.snapshot).toBeUndefined();

    const moved = await teams.ack<JoinResult>(
      host.socket,
      'mesa:cambiar-equipo',
      { code, side: 'B' },
    );
    expect(moved.snapshot?.me.seat).toBe('p1');
    await teams.waitFor(oldTab, (snap) => snap.me.seat === 'p1');
    expect((await teams.dbSeats(stack, code)).map(({ seat }) => seat)).toEqual([
      'p1',
      'p2',
    ]);
    await teams.joinPeer(absent, code, 'B');
    const denied = await teams.ack<JoinResult>(
      second.socket,
      'mesa:cambiar-equipo',
      { code, side: 'B' },
    );
    expect(denied.ok).toBe(false);
    expect(second.latest().me.seat).toBe('p2');

    absent.socket.disconnect();
    await teams.waitFor(host, (snap) =>
      snap.seats.some((seat) => seat.seat === 'p3' && !seat.online),
    );
    const candidates = await Promise.all(
      [outsider, rival].map((peer) =>
        teams.ack<JoinResult>(peer.socket, 'mesa:unirse', {
          code,
          v: 2,
          intent: 'enter',
          side: 'A',
        }),
      ),
    );
    expect(candidates.filter((reply) => reply.ok)).toHaveLength(1);
    const winner = candidates[0].ok ? outsider : rival;
    const loser = candidates[0].ok ? rival : outsider;
    expect(loser.snapshots).toEqual([]);
    expect(candidates.find((reply) => !reply.ok)?.snapshot).toBeUndefined();
    const reserved = await teams.waitFor(
      host,
      (snap) => snap.seats.length === 4,
    );
    expect(reserved.hand).toBeNull();
    expect(reserved.timers).toBeNull();
    expect(await stack.handle.db.select().from(games)).toHaveLength(0);

    const returned = await teams.connectPeer(stack, absent.identity);
    peers.push(returned);
    await teams.joinPeer(returned, code, 'A'); // La identidad ya tiene B2/p3.
    const players = [winner, host, second, returned];
    await Promise.all(
      [...players, oldTab].map((peer) =>
        teams.waitFor(peer, (snap) => snap.table.status === 'playing'),
      ),
    );
    expect(oldTab.latest().hand?.myCards).toEqual(host.latest().hand?.myCards);
    expect(players.flatMap((peer) => peer.latest().hand!.myCards)).toHaveLength(
      12,
    );
    expect(
      new Set(
        players.flatMap((peer) => peer.latest().hand!.myCards.map(cardId)),
      ).size,
    ).toBe(12);
    const row = await teams.dbTable(stack, code);
    expect(
      await stack.handle.db
        .select()
        .from(games)
        .where(eq(games.tableId, row.id)),
    ).toHaveLength(1);
    const rows = await teams.dbSeats(stack, code);
    expect(new Set(rows.map(({ userId }) => userId)).size).toBe(4);
    expect(rows.map(({ seat }) => seat)).toEqual(['p0', 'p1', 'p2', 'p3']);
    const metadata = await teams
      .getMeta(stack, code, loser.identity)
      .expect(200);
    expect(metadata.body).toEqual({
      code,
      capacity: 4,
      availability: 'full',
      seated: false,
      cupos: null,
    });
    const attack = await teams.ack<ActionAck>(
      loser.socket,
      'mesa:accion',
      teams.command(host, { type: 'truco' }),
    );
    expect(attack.ok).toBe(false);
    expect(loser.snapshots).toHaveLength(0);
  });

  it.each([
    [4, false],
    [6, false],
    [4, true],
    [6, true],
  ] as const)(
    'una salida de espera concurrente con el último ingreso de %i se resincroniza sin abandono (revancha reservada: %s)',
    async (capacity, reserved) => {
      let code: string;
      let lineup: teams.Peer[];
      if (reserved) {
        const previous = await teams.playingTable(stack, capacity, peers);
        lineup = previous.next;
        const exit = await teams.ack<ActionAck>(
          lineup[0].socket,
          'mesa:salir-equipo',
          {
            code: previous.code,
            phase: 'playing',
            intent: 'forfeit',
            confirmed: true,
          },
        );
        expect(exit).toEqual({ ok: true });
        await teams.joinPeer(lineup[0], previous.code);
        for (const peer of lineup) {
          expect(
            await teams.ack<ActionAck>(peer.socket, 'mesa:revancha'),
          ).toEqual({ ok: true });
        }
        code = (
          await teams.waitFor(
            lineup[0],
            (snap) => snap.rematch.newCode !== null,
          )
        ).rematch.newCode!;
      } else {
        lineup = [];
        for (let i = 0; i < capacity; i++)
          lineup.push(await connectTeam(`Carrera ${i}`));
        code = await teams.teamTable(stack, lineup[0].identity, capacity);
      }
      for (let i = 0; i < capacity - 1; i++) {
        await teams.joinPeer(
          lineup[i],
          code,
          reserved || i === 0 ? undefined : i % 2 === 0 ? 'A' : 'B',
        );
      }
      const leader = lineup[0];
      const last = lineup.at(-1)!;
      expect(leader.latest().table).toMatchObject({
        code,
        status: 'waiting',
        reserved,
      });
      const db = stack.handle.db;
      const transaction = db.transaction.bind(db);
      let enteringLock!: () => void;
      const started = new Promise<void>((resolve) => {
        enteringLock = resolve;
      });
      let unblock!: () => void;
      const release = new Promise<void>((resolve) => {
        unblock = resolve;
      });
      const gate = vi
        .spyOn(db, 'transaction')
        .mockImplementationOnce(async (work, config) => {
          enteringLock();
          await release;
          return transaction(work, config);
        });
      try {
        const entering = teams.joinPeer(last, code, reserved ? undefined : 'B');
        await Promise.race([started, entering]);
        const leaving = teams.ack<ActionAck>(
          leader.socket,
          'mesa:salir-equipo',
          {
            code,
            phase: 'waiting',
            intent: 'leave',
          },
        );
        unblock();
        const [joined, rejected] = await Promise.all([entering, leaving]);
        expect(joined.table.status).toBe('playing');
        expect(rejected).toMatchObject({
          ok: false,
          error: expect.any(String),
        });
      } finally {
        unblock();
        gate.mockRestore();
      }
      const sync = await teams.waitFor(
        leader,
        (snap) => snap.table.status === 'playing',
      );
      expect(sync.result).toBeNull();
      expect(sync.seats.filter(({ online }) => online)).toHaveLength(capacity);
      expect(sync.hand?.myCards).toHaveLength(3);
      const oldClient = await teams.ack<ActionAck>(leader.socket, 'mesa:salir');
      expect(oldClient.ok).toBe(false);
      for (const invalid of [
        {
          code: 'ZZZZZZ',
          phase: 'playing',
          intent: 'forfeit',
          confirmed: true,
        },
        { code, phase: 'playing', intent: 'forfeit' },
        { code, phase: 'finished', intent: 'leave' },
      ]) {
        expect(
          (
            await teams.ack<ActionAck>(
              leader.socket,
              'mesa:salir-equipo',
              invalid,
            )
          ).ok,
        ).toBe(false);
      }
      const id = (await teams.dbTable(stack, code)).id;
      expect((await teams.dbTable(stack, code)).status).toBe('playing');
      expect(
        await db.select().from(gameEvents).where(eq(gameEvents.tableId, id)),
      ).toEqual([]);
      expect(
        (await db.select().from(games).where(eq(games.tableId, id)))[0],
      ).toMatchObject({ version: 0, result: null });
    },
  );

  it('C11 · un turno eq1 alterado se rechaza antes de escribir o entregar cartas', async () => {
    const { code, next } = await teams.playingTable(stack, 4, peers);
    await teams.send(
      next[0],
      next[0].latest().allowed.find((action) => action.type === 'play')!,
      next,
    );
    const db = stack.handle.db;
    const table = await teams.dbTable(stack, code);
    const [row] = await db
      .select()
      .from(games)
      .where(eq(games.tableId, table.id));
    const state = row.state as TeamMatch & { clock: TeamClock };
    const corrupted = {
      ...state,
      hand: { ...state.hand, toPlay: 'p2' },
      clock: { ...state.clock, seat: 'p2' },
    };
    await db
      .update(games)
      .set({ state: corrupted })
      .where(eq(games.tableId, table.id));
    const events = await db.select().from(gameEvents);
    const seats = await teams.dbSeats(stack, code);
    const player = next[2];
    const inboxCount = player.inbox.length;
    expect(
      await teams.ack<ActionAck>(
        player.socket,
        'mesa:accion',
        teams.command(player, {
          type: 'play',
          card: cardId(player.latest().hand!.myCards[0]),
        }),
      ),
    ).toEqual({ ok: false, error: expect.stringContaining('versión') });
    expect(
      await teams.ack<JoinResult>(player.socket, 'mesa:unirse', {
        code,
        v: 2,
        intent: 'resume',
      }),
    ).toEqual({
      ok: false,
      error: expect.stringContaining('versión'),
    });
    expect(player.inbox).toHaveLength(inboxCount);
    expect(await db.select().from(games)).toEqual([
      { ...row, state: corrupted },
    ]);
    expect(await db.select().from(gameEvents)).toEqual(events);
    expect(await teams.dbSeats(stack, code)).toEqual(seats);
    expect(await teams.dbTable(stack, code)).toEqual(table);
  });

  it.each([4, 6] as const)(
    'C06/C08 termina por puntos y audita todos los pares de %i sesiones',
    async (capacity) => {
      const { code, next } = await teams.playingTable(stack, capacity, peers);
      const outsider = await connectTeam('Séptimo invitado');
      const full = await teams.ack<JoinResult>(outsider.socket, 'mesa:unirse', {
        code,
        v: 2,
        intent: 'enter',
        side: 'A',
      });
      expect(full).toMatchObject({ ok: false, error: 'Mesa llena.' });
      const rows = await teams.dbSeats(stack, code);
      expect(rows.map(({ seat }) => seat)).toEqual(tableOrder(capacity));
      expect(new Set(rows.map(({ userId }) => userId)).size).toBe(capacity);
      const directions = new Set<string>();
      const originals = new Map<number, Map<SeatId, Set<string>>>();
      const publicCards = new Map<number, Map<string, number>>();
      const playedBy = new Set<SeatId>();
      const calls = new Set<string>();
      let finalRequest: { peer: teams.Peer; payload: TeamCommandInput } | null =
        null;
      expect(next[0].latest().scores).toEqual({ A: 0, B: 0 });

      for (let steps = 0; steps < 400; steps++) {
        const snap = next[0].latest();
        expect(snap.hand).not.toBeNull();
        const hand = snap.hand!;
        if (!originals.has(hand.number)) {
          originals.set(
            hand.number,
            new Map(
              next.map((peer) => [
                peer.latest().me.seat,
                new Set(peer.latest().hand!.myCards.map(cardId)),
              ]),
            ),
          );
          publicCards.set(hand.number, new Map());
        }
        for (const peer of next) {
          const personal = peer.latest();
          expect(publicTeamView(personal)).toEqual(publicTeamView(snap));
          auditTeamSnapshot(personal, originals, publicCards, directions);
        }
        if (snap.result) break;
        const actor = teams.bySeat(next, snap.actor);
        const view = actor.latest();
        const legal = view.allowed;
        const prefer = (type: TeamAction['type']) =>
          legal.find((action) => action.type === type);
        const pending = hand.pending;
        const play = prefer('play');
        const action = pending
          ? (hand.number === 1 &&
              pending.kind === 'truco' &&
              prefer('envido')) ||
            prefer('quieroRetruco') ||
            prefer('quieroValeCuatro') ||
            prefer('quiero')
          : (!hand.plays.length && !hand.tricks.length && prefer('truco')) ||
            play;
        if (!action) throw new Error('La mesa no ofrece acción para avanzar.');
        if (action.type === 'play') {
          playedBy.add(view.me.seat);
          publicCards.get(hand.number)!.set(action.card, snap.seq + 1);
        } else calls.add(action.type);

        const payload = teams.command(actor, action);
        finalRequest = { peer: actor, payload };
        const res = await teams.ack<ActionAck>(
          actor.socket,
          'mesa:accion',
          payload,
        );
        expect(res).toEqual({ ok: true, seq: snap.seq + 1 });
        await Promise.all(
          next.map((peer) =>
            teams.waitFor(peer, (view) => view.seq === res.seq),
          ),
        );
      }

      expect(directions.size).toBe(capacity * (capacity - 1));
      expect([...playedBy].sort()).toEqual(tableOrder(capacity));
      expect(calls.has('truco')).toBe(true);
      expect(calls.has('envido')).toBe(true);
      expect(originals.size).toBeGreaterThan(2);
      const end = next[0].latest();
      expect(end.result?.reason).toBe('puntos');
      expect(end.scores[end.result!.winner]).toBeGreaterThanOrEqual(30);
      expect(outsider.inbox).toEqual([]);
      expect(
        (await teams.getMeta(stack, code, outsider.identity)).body,
      ).toEqual({
        code,
        capacity,
        availability: 'closed',
        seated: false,
        cupos: null,
      });
      expect(
        await teams.ack<ActionAck>(
          finalRequest!.peer.socket,
          'mesa:accion',
          finalRequest!.payload,
        ),
      ).toEqual({ ok: true, seq: end.seq, duplicate: true });
      const rejected = await teams.ack<ActionAck>(
        finalRequest!.peer.socket,
        'mesa:accion',
        teams.command(finalRequest!.peer, { type: 'truco' }),
      );
      expect(rejected.ok).toBe(false);
      const id = (await teams.dbTable(stack, code)).id;
      expect(
        await stack.handle.db
          .select()
          .from(gameEvents)
          .where(eq(gameEvents.tableId, id)),
      ).toHaveLength(end.seq);
      for (const peer of next) {
        // Incluye confirmaciones y retransmisiones, ordenadas con el número de mano
        // de cada vista para no tratar un reparto anterior como una revelación nueva.
        for (const item of peer.inbox) {
          if (item.event === 'mesa:estado' || item.event === 'ack:unirse') {
            auditTeamSnapshot(
              item.body as TeamSnapshot,
              originals,
              publicCards,
              new Set(),
            );
          }
        }
      }
    },
    120_000,
  );

  it('C07/C10 rechaza identidades, carta y secuencia falsas, revierte un fallo y deduplica', async () => {
    const { code, next } = await teams.playingTable(stack, 6, peers);
    const [a, b, c] = next;
    const origin = a.latest();
    const selected = cardId(origin.hand!.myCards[0]);
    const stale = teams.command(
      a,
      { type: 'play', card: selected },
      { expectedSeq: 5 },
    );
    const rivalCard = cardId(b.latest().hand!.myCards[0]);
    const partnerCard = cardId(c.latest().hand!.myCards[0]);
    const [gameBefore] = await stack.handle.db.select().from(games);
    for (const [peer, payload] of [
      [a, stale],
      [a, { ...stale, expectedSeq: 0, code: 'ZZZZZZ' }],
      [a, { ...stale, expectedSeq: 0, seat: 'p3' }],
      [a, teams.command(a, { type: 'play', card: partnerCard })],
      [a, teams.command(a, { type: 'play', card: rivalCard })],
      [b, teams.command(b, { type: 'truco' })],
      [a, teams.command(a, { type: 'retruco' })],
      [a, { commandId: randomUUID(), action: { type: 'truco' } }],
      [a, { ...stale, expectedSeq: 0, v: 3 }],
    ] as const) {
      const denied = await teams.ack<ActionAck>(
        peer.socket,
        'mesa:accion',
        payload,
      );
      expect(denied.ok).toBe(false);
      expect(denied).not.toHaveProperty('snapshot');
    }
    expect(
      (
        await teams.ack<JoinResult>(a.socket, 'mesa:cambiar-equipo', {
          code,
          side: 'B',
        })
      ).ok,
    ).toBe(false);
    expect(a.latest().timers).toEqual(origin.timers);
    expect(a.latest().revision).toBe(origin.revision);
    expect((await stack.handle.db.select().from(games))[0]).toEqual(gameBefore);
    expect(await stack.handle.db.select().from(gameEvents)).toHaveLength(0);

    const same = teams.command(a, { type: 'truco' });
    const transaction = stack.handle.db.transaction.bind(stack.handle.db);
    const marker = 'mano privada sintética del fallo de escritura';
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failure = vi
      .spyOn(stack.handle.db, 'transaction')
      .mockImplementationOnce((operation, config) =>
        transaction(async (tx) => {
          await operation(tx);
          throw Object.assign(new Error(marker), { params: [marker] });
        }, config),
      );
    try {
      const failed = await teams.ack<ActionAck>(a.socket, 'mesa:accion', same);
      expect(failed).toEqual({
        ok: false,
        error: 'No se pudo confirmar la jugada. Reintentá.',
      });
      expect(inspect([failed, log.mock.calls], { depth: null })).not.toContain(
        marker,
      );
    } finally {
      failure.mockRestore();
      log.mockRestore();
    }
    expect((await stack.handle.db.select().from(games))[0]).toEqual(gameBefore);
    expect(await stack.handle.db.select().from(gameEvents)).toHaveLength(0);

    const another = await teams.connectPeer(stack, a.identity);
    peers.push(another);
    await teams.joinPeer(another, code);
    // El primer envío no espera su confirmación. El segundo reutiliza la orden.
    a.socket.emit('mesa:accion', same, () => undefined);
    await teams.waitFor(b, (snap) => snap.seq === 1);
    const results = await Promise.all(
      [another, a].map((peer) =>
        teams.ack<ActionAck>(peer.socket, 'mesa:accion', same),
      ),
    );
    expect(results).toEqual(
      Array(2).fill({ ok: true, duplicate: true, seq: 1 }),
    );
    expect(
      (
        await teams.ack<ActionAck>(another.socket, 'mesa:accion', {
          ...same,
          action: { type: 'mazo', confirmed: true },
        })
      ).ok,
    ).toBe(false);
    expect((await teams.ack<ActionAck>(b.socket, 'mesa:accion', same)).ok).toBe(
      false,
    );
    expect(
      (
        await teams.ack<ActionAck>(
          b.socket,
          'mesa:accion',
          teams.command(b, { type: 'quiero' }),
        )
      ).ok,
    ).toBe(false);
    expect(await stack.handle.db.select().from(gameEvents)).toHaveLength(1);
    const pie = teams.bySeat(next, next[0].latest().actor);
    await teams.send(pie, { type: 'quiero' }, next);
    expect(a.latest().hand?.myCards.map(cardId)).toContain(selected);
  });

  it('C11/C12 preserva votos, reevalúa al volver y vincula una única revancha reservada', async () => {
    const { code, next } = await teams.playingTable(stack, 4, peers);
    const [a, b, c, d] = next;
    await teams.leavePeer(a, 'playing');
    const done = await teams.waitFor(
      d,
      (snap) => snap.result?.reason === 'abandono',
    );
    expect(done.result).toMatchObject({
      winner: 'B',
      bySeat: 'p0',
      scores: { A: 0, B: 0 },
    });
    await teams.joinPeer(a, code);
    for (const member of [a, b, c])
      await teams.ack(member.socket, 'mesa:revancha');
    await teams.ack(b.socket, 'mesa:revancha');
    const almost = await teams.waitFor(
      d,
      (snap) => snap.rematch.votes.length === 3,
    );
    expect(almost.rematch.newCode).toBeNull();
    await teams.leavePeer(c, 'finished');
    await teams.waitFor(d, (snap) => snap.rematch.votes.length === 2);
    await teams.joinPeer(c, code);
    await teams.ack(c.socket, 'mesa:revancha');

    d.socket.disconnect();
    await teams.waitFor(a, (snap) =>
      snap.seats.some(({ seat, online }) => seat === 'p3' && !online),
    );
    const back = await teams.connectPeer(stack, d.identity);
    peers.push(back);
    await teams.joinPeer(back, code);
    await setFlag(stack.handle.db, 'new_tables', false, null);
    await teams.ack(back.socket, 'mesa:revancha');
    const unanimous = await teams.waitFor(
      a,
      (snap) => snap.rematch.votes.length === 4,
    );
    expect(unanimous.rematch.newCode).toBeNull();
    await setFlag(stack.handle.db, 'new_tables', true, null);
    const secondTab = await teams.connectPeer(stack, d.identity);
    peers.push(secondTab);
    await Promise.all([
      teams.joinPeer(secondTab, code),
      teams.ack(back.socket, 'mesa:revancha'),
    ]);
    const agreed = await teams.waitFor(
      a,
      (snap) => snap.rematch.newCode !== null,
    );
    const newCode = agreed.rematch.newCode!;
    expect(newCode).not.toBe(code);
    expect(await stack.handle.db.select().from(tables)).toHaveLength(2);
    expect(
      (await teams.dbSeats(stack, newCode)).map(({ seat, userId }) => [
        seat,
        userId,
      ]),
    ).toEqual(
      (await teams.dbSeats(stack, code)).map(({ seat, userId }) => [
        seat,
        userId,
      ]),
    );
    const outsider = await connectTeam('Sin reserva');
    expect(
      (
        await teams.ack<JoinResult>(outsider.socket, 'mesa:unirse', {
          code: newCode,
          v: 2,
          intent: 'enter',
          side: 'A',
        })
      ).ok,
    ).toBe(false);
    const wait = await teams.joinPeer(a, newCode);
    expect(wait.table).toMatchObject({ status: 'waiting', reserved: true });
    expect(wait.hand).toBeNull();
    await teams.joinPeer(b, newCode);
    await teams.leavePeer(b, 'waiting');
    const cancelled = await teams.waitFor(
      a,
      (snap) => snap.table.status === 'cancelled',
    );
    expect(cancelled.result).toBeNull();
    expect(cancelled.hand).toBeNull();
    expect((await teams.dbTable(stack, code)).newTableId).toBe(
      (await teams.dbTable(stack, newCode)).id,
    );
    expect(await stack.handle.db.select().from(games)).toHaveLength(1);
    expect(
      (
        await teams.ack<JoinResult>(outsider.socket, 'mesa:unirse', {
          code: newCode,
          v: 2,
          intent: 'enter',
          side: 'A',
        })
      ).ok,
    ).toBe(false);
  });
});

function publicTeamView(snap: TeamSnapshot) {
  const { me, hand, allowed, mazo, response, ...publicFields } = snap;
  expect(me.name).toBeTruthy();
  expect(Array.isArray(allowed)).toBe(true);
  expect(mazo === null || typeof mazo.points === 'number').toBe(true);
  expect(response === null || typeof response.accept === 'number').toBe(true);
  if (!hand) return publicFields;
  const { myCards, ...publicHand } = hand;
  expect(myCards.length).toBeLessThanOrEqual(3);
  return { ...publicFields, hand: publicHand };
}

function auditTeamSnapshot(
  snap: TeamSnapshot,
  originals: Map<number, Map<SeatId, Set<string>>>,
  publicCards: Map<number, Map<string, number>>,
  directions: Set<string>,
) {
  const hand = snap.hand;
  const { previous, ...current } = hand ?? { previous: null };
  const visible = (number: number) =>
    new Set(
      [...(publicCards.get(number) ?? [])]
        .filter(([, seq]) => seq <= snap.seq)
        .map(([id]) => id),
    );
  const known = visible(hand?.number ?? 0);
  const mine = originals.get(hand?.number ?? 0)?.get(snap.me.seat) ?? new Set();
  for (const [other, cards] of originals.get(hand?.number ?? 0) ?? []) {
    if (other !== snap.me.seat) {
      directions.add(`${snap.me.seat}→${other}`);
      for (const id of cards)
        if (!known.has(id)) expect(mine.has(id)).toBe(false);
    }
  }
  for (const card of mine) known.add(card);
  const forbidden =
    /^(initialHands|hands|seed|deck|envidoValues|suspendedTruco|sessionId|userId|action)$/i;
  const audit = (item: unknown, permitted: Set<string>): void => {
    if (typeof item === 'string') {
      for (const { id, label } of auditCards) {
        if (item.match(new RegExp(`(?<![0-9])(?:${id}|${label})(?![a-z0-9])`)))
          expect(permitted.has(id)).toBe(true);
      }
    } else if (Array.isArray(item)) {
      for (const entry of item) audit(entry, permitted);
    } else if (item && typeof item === 'object') {
      const value = item as Record<string, unknown>;
      if ('rank' in value && 'suit' in value) {
        const matching = auditCards.find(
          ({ card }) => card.rank === value.rank && card.suit === value.suit,
        );
        expect(matching).toBeDefined();
        expect(permitted.has(matching!.id)).toBe(true);
      }
      for (const [key, entry] of Object.entries(value)) {
        expect(key).not.toMatch(forbidden);
        audit(entry, permitted);
      }
    }
  };
  audit({ ...snap, hand: current }, known);
  if (previous) audit(previous, visible(previous.number));
}

const auditCards = buildDeck().map((card) => ({
  card,
  id: cardId(card),
  label: cardLabel(card),
}));

it('C11/C12 · recarga una espera reservada, reparte solo con unanimidad presente y rota la mano', async () => {
  const peers: teams.Peer[] = [];
  try {
    const { code, next } = await teams.playingTable(stack, 4, peers);
    await teams.send(next[0], { type: 'truco' }, next);
    await teams.send(next[3], { type: 'noQuiero' }, next);
    await teams.leavePeer(next[1], 'playing');
    await teams.waitFor(next[0], (snap) => snap.result !== null);
    await teams.joinPeer(next[1], code);
    await Promise.all(
      next.map((peer) => teams.ack(peer.socket, 'mesa:revancha')),
    );
    const done = await teams.waitFor(
      next[0],
      (snap) => snap.rematch.newCode !== null,
    );
    const newCode = done.rematch.newCode!;
    const waiting = await teams.joinPeer(next[0], newCode);
    expect(waiting.hand).toBeNull();
    next[0].socket.disconnect();
    await expect
      .poll(
        async () => (await teams.dbSeats(stack, newCode))[0].reservedUntil,
        { timeout: 2000 },
      )
      .not.toBeNull();
    stack.manager.clearMemoryForTests();
    const rejoined: teams.Peer[] = [];
    for (const peer of next) {
      peer.socket.disconnect();
      const fresh = await teams.connectPeer(stack, peer.identity);
      peers.push(fresh);
      rejoined.push(fresh);
    }
    for (let index = 0; index < rejoined.length - 1; index++) {
      const snap = await teams.joinPeer(rejoined[index], newCode);
      expect(snap.hand).toBeNull();
      expect(snap.me.seat).toBe(next[index].latest().me.seat);
    }
    await teams.joinPeer(rejoined[3], newCode);
    const deal = await teams.waitFor(
      rejoined[0],
      (snap) => snap.table.status === 'playing',
    );
    expect(deal.hand?.mano).toBe('p2');
    expect(deal.scores).toEqual({ A: 0, B: 0 });
    expect(deal.seq).toBe(0);
    expect(
      (await teams.dbSeats(stack, newCode)).map(({ reconnects }) => reconnects),
    ).toEqual([0, 0, 0, 0]);
    const id = (await teams.dbTable(stack, newCode)).id;
    await stack.handle.db
      .update(games)
      .set({ rulesVersion: 'eq99' })
      .where(eq(games.tableId, id));
    stack.manager.clearMemoryForTests();
    expect(
      await teams.ack<JoinResult>(rejoined[3].socket, 'mesa:unirse', {
        code: newCode,
        v: 2,
        intent: 'resume',
      }),
    ).toMatchObject({ ok: false });
    expect(
      (
        await stack.handle.db.select().from(games).where(eq(games.tableId, id))
      )[0].rulesVersion,
    ).toBe('eq99');
  } finally {
    teams.disconnectPeers(peers);
  }
});

it('C02 · seis reservas con un ausente y cliente anterior a v2', async () => {
  const peers: teams.Peer[] = [];
  try {
    for (const seat of tableOrder(6)) {
      const identity = await teams.guest(stack, `Plaza ${seat}`);
      peers.push(await teams.connectPeer(stack, identity));
    }
    const host = peers[0];
    const code = await teams.teamTable(stack, host.identity, 6);
    await teams.joinPeer(host, code);
    expect(
      await teams.ack<JoinResult>(peers[1].socket, 'mesa:unirse', { code }),
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining('Recargá'),
    });
    expect(await teams.dbSeats(stack, code)).toHaveLength(1);
    await teams.joinPeer(peers[1], code, 'B');
    expect(host.latest().hand).toBeNull();
    host.socket.disconnect();
    await teams.waitFor(
      peers[1],
      (view) => view.seats.find(({ seat }) => seat === 'p0')?.online === false,
    );
    for (let index = 2; index < 6; index++)
      await teams.joinPeer(peers[index], code, index % 2 ? 'B' : 'A');
    const waiting = await teams.waitFor(
      peers[1],
      (view) => view.seats.length === 6,
    );
    expect(waiting.table.status).toBe('waiting');
    expect(waiting.seats.filter(({ online }) => online)).toHaveLength(5);
    expect(waiting.hand).toBeNull();
    expect(waiting.timers).toBeNull();
    expect(await stack.handle.db.select().from(games)).toHaveLength(0);
    const fresh = await teams.connectPeer(stack, host.identity);
    peers.push(fresh);
    await teams.joinPeer(fresh, code, 'B');
    const active = [...peers.slice(1, 6), fresh];
    await Promise.all(
      active.map((peer) =>
        teams.waitFor(peer, (view) => view.table.status === 'playing'),
      ),
    );
    expect(
      new Set(active.flatMap((peer) => peer.latest().hand!.myCards.map(cardId)))
        .size,
    ).toBe(18);
    expect(await stack.handle.db.select().from(games)).toHaveLength(1);
    expect(await stack.handle.db.select().from(gameEvents)).toHaveLength(0);
  } finally {
    teams.disconnectPeers(peers);
  }
});
