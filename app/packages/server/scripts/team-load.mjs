import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { cardId } from '@limfosan/juego-truco';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Client, Pool } from 'pg';
import { io } from 'socket.io-client';
import { createApp } from '../dist/app.js';
import { loadConfig } from '../dist/config.js';
import { migrateDb } from '../dist/db/client.js';
import * as schema from '../dist/db/schema.js';
import { LogEmailSender } from '../dist/email.js';
import { setFlag } from '../dist/flags.js';
import { MatchManager } from '../dist/game/manager.js';
import { attachRooms } from '../dist/game/rooms.js';

const help =
  'LOAD_DATABASE_URL=postgres://usuario:clave@127.0.0.1:5433/postgres npm run load:teams';

class LoadFailure extends Error {}

function target() {
  const url = new URL(process.env.LOAD_DATABASE_URL ?? '');
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    url.hostname !== '127.0.0.1' ||
    !url.port ||
    url.pathname !== '/postgres' ||
    url.search ||
    url.hash
  )
    throw new LoadFailure('Destino no permitido');
  return url;
}

function limitPerMinute(max) {
  let left = 0;
  let until = 0;
  return async () => {
    for (;;) {
      const now = Date.now();
      if (now >= until) {
        left = max;
        until = now + 60_200;
      }
      if (left > 0) {
        left -= 1;
        return;
      }
      await delay(until - now);
    }
  };
}

async function start(handle, databaseUrl) {
  const config = loadConfig({
    NODE_ENV: 'development',
    DATABASE_URL: databaseUrl,
    APP_URL: 'http://127.0.0.1:3000',
    ALLOW_INSECURE_COOKIES: '1',
  });
  const manager = new MatchManager(config, handle.db);
  const app = createApp(config, {
    db: handle,
    manager,
    sender: new LogEmailSender(),
  });
  const server = createServer(app);
  const rooms = attachRooms(server, config, handle.db, manager);
  await new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    address: 'http://127.0.0.1:' + server.address().port,
    close: rooms.close,
  };
}

async function post(address, path, body, headers = {}) {
  const res = await fetch(address + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    redirect: 'error',
  });
  if (!res.ok) throw new LoadFailure(`${path} respondió ${res.status}`);
  return {
    body: await res.json(),
    cookie: res.headers.getSetCookie()[0]?.split(';')[0],
  };
}

async function socketFor(address, identity, sampled, beforeConnect) {
  await beforeConnect();
  const socket = io(address, {
    transports: ['websocket'],
    autoConnect: false,
    reconnection: false,
    extraHeaders: { cookie: identity.cookie },
  });
  const peer = { socket, identity, snap: null };
  socket.on('mesa:estado', (snap) => {
    peer.snap = snap;
    sampled.bytes.push(Buffer.byteLength(JSON.stringify(snap)));
  });
  try {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new LoadFailure('Venció la conexión de carga')),
        6000,
      );
      socket.once('connect', () => {
        clearTimeout(timeout);
        resolve();
      });
      socket.once('connect_error', () => {
        clearTimeout(timeout);
        reject(new LoadFailure('No se pudo conectar el cliente local'));
      });
      socket.connect();
    });
    return peer;
  } catch (error) {
    socket.disconnect();
    throw error;
  }
}

async function ack(peer, event, ...args) {
  const result = await peer.socket.timeout(7000).emitWithAck(event, ...args);
  if (!result.ok) throw new LoadFailure(`Falló ${event}`);
  return result;
}

async function join(peer, code, capacity, side) {
  const input =
    capacity === 2
      ? { code }
      : side
        ? { code, v: 2, intent: 'enter', side }
        : { code, v: 2, intent: 'resume' };
  const result = await ack(peer, 'mesa:unirse', input);
  if (peer.snap?.table.code !== code || peer.snap.seq <= result.snapshot.seq)
    peer.snap = result.snapshot;
}

async function converge(peers, condition) {
  const end = performance.now() + 7000;
  while (!peers.every((peer) => peer.snap && condition(peer.snap))) {
    if (performance.now() > end)
      throw new LoadFailure('Las vistas no convergieron');
    await delay(3);
  }
}

function publicView(snap) {
  return JSON.stringify({
    code: snap.table.code,
    seq: snap.seq,
    scores: snap.scores,
    pending: snap.hand?.pending,
    toPlay: snap.hand?.toPlay,
    tricks: snap.v === 2 ? snap.hand?.tricks : snap.hand?.trickWinners,
    plays: snap.v === 2 ? snap.hand?.plays : snap.hand?.played,
    result: snap.result,
  });
}

function act(snap) {
  const pending = snap.hand?.pending;
  const actor =
    snap.v === 2
      ? snap.actor
      : pending
        ? pending.by === 'p0'
          ? 'p1'
          : 'p0'
        : snap.hand.toPlay;
  return { actor, pending };
}

async function game(peers, code, sampled) {
  await converge(peers, (snap) => snap.table.status === 'playing');
  // Revisa el reparto al comienzo en todas las vistas.
  const cards = peers.flatMap(({ snap }) => snap.hand.myCards.map(cardId));
  if (new Set(cards).size !== 3 * peers.length)
    throw new LoadFailure('El reparto no es único');
  for (let step = 0; step < 500; step++) {
    const { snap } = peers[0];
    if (snap.result) {
      if (
        snap.result.reason !== 'puntos' ||
        snap.scores[snap.result.winner] < 30
      )
        throw new LoadFailure('El cierre no fue por puntos');
      return;
    }
    const { actor, pending } = act(snap);
    const member = peers.find(({ snap }) => snap.me.seat === actor);
    const legal = (type) =>
      member.snap.allowed.find((action) => action.type === type);
    const action = pending
      ? (legal('quieroRetruco') ?? legal('quieroValeCuatro') ?? legal('quiero'))
      : (legal('truco') ?? legal('play'));
    if (!action) throw new LoadFailure('No hay jugadas para avanzar');
    const payload = {
      commandId: randomUUID(),
      action,
      ...(snap.v === 2 ? { v: 2, code, expectedSeq: snap.seq } : {}),
    };
    const sent = performance.now();
    const reply = await ack(member, 'mesa:accion', payload);
    sampled.ack.push(performance.now() - sent);
    if (reply.seq !== snap.seq + 1)
      throw new LoadFailure('La orden no produjo una transición única');
    await converge(peers, (next) => next.seq === reply.seq);
    sampled.converged.push(performance.now() - sent);
    if (
      peers.some(({ snap }) => publicView(snap) !== publicView(peers[0].snap))
    ) {
      throw new LoadFailure('Las vistas públicas divergen');
    }
  }
  throw new LoadFailure('La mesa no terminó dentro del límite de jugadas');
}

function summary(values) {
  if (!values.length) return { n: 0, median: null, p95: null };
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2
      ? sorted[middle]
      : (sorted[middle - 1] + sorted[middle]) / 2;
  return {
    n: sorted.length,
    median: Number(median.toFixed(2)),
    p95: Number(sorted[Math.ceil(sorted.length * 0.95) - 1].toFixed(2)),
  };
}

async function cohort(
  handle,
  databaseUrl,
  queryCount,
  beforeGuest,
  beforeCreate,
  capacity,
  size,
) {
  const before = process.memoryUsage();
  const queriesBefore = queryCount();
  const backend = await start(handle, databaseUrl);
  const beforeConnect = limitPerMinute(60);
  const sampled = { ack: [], converged: [], bytes: [] };
  const sockets = new Set();
  try {
    // Crea las identidades antes de reservar lugares. Respeta 30 altas de
    // invitados y 10 mesas por minuto, incluso entre grupos.
    const identities = await Promise.all(
      Array.from({ length: capacity * size }, async (_, index) => {
        await beforeGuest();
        const guest = await post(backend.address, '/api/session/guest', {
          displayName: `Carga local ${index}`,
        });
        return { cookie: guest.cookie, csrf: guest.body.csrfToken };
      }),
    );
    const scenarios = Array.from({ length: size }, async (_, index) => {
      const group = identities.slice(index * capacity, (index + 1) * capacity);
      await beforeCreate();
      const peers = await Promise.all(
        group.map(async (identity) => {
          const peer = await socketFor(
            backend.address,
            identity,
            sampled,
            beforeConnect,
          );
          sockets.add(peer.socket);
          return peer;
        }),
      );
      const options = capacity === 2 ? {} : { capacity, side: 'A' };
      const {
        body: { code },
      } = await post(backend.address, '/api/mesas', options, {
        cookie: group[0].cookie,
        'x-csrf-token': group[0].csrf,
      });
      await Promise.all(
        peers.map((peer, position) =>
          join(
            peer,
            code,
            capacity,
            position === 0 ? undefined : position % 2 ? 'B' : 'A',
          ),
        ),
      );
      return { peers, code };
    });
    const formed = await Promise.all(scenarios);
    await Promise.all(
      formed.map(({ peers, code }) => game(peers, code, sampled)),
    );
    for (const { peers, code } of formed) {
      const prior = peers[0].snap;
      peers[0].socket.disconnect();
      const returned = await socketFor(
        backend.address,
        peers[0].identity,
        sampled,
        beforeConnect,
      );
      sockets.add(returned.socket);
      await join(returned, code, capacity);
      peers[0] = returned;
      if (publicView(returned.snap) !== publicView(prior))
        throw new LoadFailure('La reconexión alteró el resultado');

      await Promise.all(peers.map((peer) => ack(peer, 'mesa:revancha')));
      await converge(peers, (snap) => Boolean(snap.rematch.newCode));
      const next = peers[0].snap.rematch.newCode;
      if (
        next === code ||
        peers.some(({ snap }) => snap.rematch.newCode !== next)
      )
        throw new LoadFailure('Códigos de revancha divergentes');
    }
    const after = process.memoryUsage();
    console.log(
      JSON.stringify({
        capacity,
        tables: size,
        actionAckMs: summary(sampled.ack),
        convergenceMs: summary(sampled.converged),
        snapshotBytes: summary(sampled.bytes),
        snapshotBytesTotal: sampled.bytes.reduce((sum, n) => sum + n, 0),
        queries: queryCount() - queriesBefore,
        rssBytes: after.rss,
        rssDeltaBytes: after.rss - before.rss,
        heapUsedBytes: after.heapUsed,
        heapDeltaBytes: after.heapUsed - before.heapUsed,
      }),
    );
  } finally {
    for (const socket of sockets) socket.disconnect();
    await backend.close();
  }
}

async function main() {
  if (process.argv.includes('--help')) {
    console.log(help);
    return;
  }
  let base;
  try {
    base = target();
  } catch {
    console.error(
      `Usá un PostgreSQL 16 local descartable con puerto explícito. ${help}`,
    );
    process.exitCode = 2;
    return;
  }
  // Aplica los límites HTTP de desarrollo, aunque se invoque desde CI.
  process.env.NODE_ENV = 'development';
  const admin = new Client({
    connectionString: base.toString(),
    connectionTimeoutMillis: 4000,
  });
  const database =
    'truco_load_' + randomUUID().replaceAll('-', '').slice(0, 16);
  let created = false;
  let pool;
  try {
    await admin.connect();
    const version = await admin.query('SHOW server_version_num');
    if (Math.floor(Number(version.rows[0].server_version_num) / 10_000) !== 16)
      throw new LoadFailure('Se requiere PostgreSQL 16');
    await admin.query(`CREATE DATABASE "${database}" TEMPLATE template0`);
    created = true;
    base.pathname = '/' + database;
    pool = new Pool({
      connectionString: base.toString(),
      max: 10,
      connectionTimeoutMillis: 4000,
    });
    let queries = 0;
    const db = drizzle(pool, {
      schema,
      logger: {
        logQuery() {
          queries += 1;
        },
      },
    });
    await migrateDb(db);
    await setFlag(db, 'team_tables', true, null);
    const beforeGuest = limitPerMinute(30);
    const beforeCreate = limitPerMinute(10);
    for (const count of [1, 10]) {
      for (const capacity of [2, 4, 6])
        await cohort(
          { db, pool },
          base.toString(),
          () => queries,
          beforeGuest,
          beforeCreate,
          capacity,
          count,
        );
    }
  } finally {
    if (pool) await pool.end();
    if (created) await admin.query(`DROP DATABASE "${database}"`);
    await admin.end();
  }
}

main().catch((error) => {
  console.error(
    error instanceof LoadFailure
      ? error.message
      : 'Falló la carga local. Verificá que PostgreSQL 16 esté accesible y el rol pueda crear una base descartable.',
  );
  process.exitCode = 1;
});
