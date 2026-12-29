import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { expect } from 'vitest';
import type {
  ActionAck,
  JoinResult,
  SeatId,
  Team,
  TeamAction,
  TeamCapacity,
  TeamCommandInput,
  TeamExitInput,
  TeamSnapshot,
} from '@limfosan/shared';
import { tableSeats, tables } from '../src/db/index.js';
import { setFlag } from '../src/flags.js';
import {
  ioClient,
  request,
  type ClientSocket,
  type TestStack,
} from './helpers.js';

export interface TeamGuest {
  userId: string;
  csrf: string;
  cookie: string;
}

export async function guest(
  stack: TestStack,
  displayName: string,
): Promise<TeamGuest> {
  const { body, headers } = await request(stack.app)
    .post('/api/session/guest')
    .send({ displayName })
    .expect(200);
  return {
    userId: body.user.id,
    csrf: body.csrfToken,
    cookie: (headers['set-cookie'] as unknown as string[])[0].split(';')[0],
  };
}

export function createOnline(
  stack: TestStack,
  identity: TeamGuest,
  options: Record<string, unknown>,
) {
  return request(stack.app)
    .post('/api/mesas')
    .set('Cookie', identity.cookie)
    .set('x-csrf-token', identity.csrf)
    .send(options);
}

export async function teamTable(
  stack: TestStack,
  identity: TeamGuest,
  capacity: TeamCapacity,
  side: Team = 'A',
): Promise<string> {
  await setFlag(stack.handle.db, 'team_tables', true, null);
  const { body } = await createOnline(stack, identity, {
    capacity,
    side,
  }).expect(201);
  return body.code;
}

export function getMeta(stack: TestStack, code: string, identity: TeamGuest) {
  return request(stack.app)
    .get(`/api/mesas/${code}`)
    .set('Cookie', identity.cookie);
}

export function ack<T>(
  socket: ClientSocket,
  event: string,
  ...args: unknown[]
): Promise<T> {
  return socket.timeout(5000).emitWithAck(event, ...args) as Promise<T>;
}

export interface Peer {
  identity: TeamGuest;
  socket: ClientSocket;
  snapshots: TeamSnapshot[];
  inbox: Array<{ event: string; body: unknown }>;
  latest: () => TeamSnapshot;
}

export async function connectPeer(
  stack: TestStack,
  identity: TeamGuest,
): Promise<Peer> {
  const socket = ioClient(stack.url, {
    transports: ['websocket'],
    extraHeaders: { cookie: identity.cookie },
    reconnection: false,
    autoConnect: false,
  });
  const snapshots: TeamSnapshot[] = [];
  const inbox: Peer['inbox'] = [];
  socket.onAny((event, body) => inbox.push({ event, body }));
  socket.on('mesa:estado', (snap: TeamSnapshot) => {
    if (snap.v === 2) snapshots.push(snap);
  });
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      socket.disconnect();
      reject(new Error('Socket sin conexión'));
    }, 5000);
    socket.once('connect', () => {
      clearTimeout(timeout);
      resolve();
    });
    socket.once('connect_error', (error) => {
      clearTimeout(timeout);
      socket.disconnect();
      reject(error);
    });
    socket.connect();
  });
  return {
    identity,
    socket,
    snapshots,
    inbox,
    latest: () => {
      const snap = snapshots.at(-1);
      if (!snap) throw new Error('No llegó la vista de equipos.');
      return snap;
    },
  };
}

export async function joinPeer(
  peer: Peer,
  code: string,
  side?: Team,
): Promise<TeamSnapshot> {
  const reply = await ack<JoinResult>(
    peer.socket,
    'mesa:unirse',
    side
      ? { code, v: 2, intent: 'enter', side }
      : { code, v: 2, intent: 'resume' },
  );
  expect(reply.ok, reply.error).toBe(true);
  const snap = reply.snapshot;
  if (snap?.v !== 2) throw new Error('No llegó la confirmación v2.');
  peer.inbox.push({ event: 'ack:unirse', body: snap });
  const latest = peer.snapshots.at(-1);
  if (!latest || latest.table.code !== code || latest.revision <= snap.revision)
    peer.snapshots.push(snap);
  return snap;
}

export async function leavePeer(
  peer: Peer,
  phase: TeamSnapshot['table']['status'],
): Promise<void> {
  const code = peer.latest().table.code;
  const input: TeamExitInput =
    phase === 'playing'
      ? { code, phase, intent: 'forfeit', confirmed: true }
      : { code, phase, intent: 'leave' };
  expect(await ack<ActionAck>(peer.socket, 'mesa:salir-equipo', input)).toEqual(
    { ok: true },
  );
}

export async function waitFor(
  peer: Peer,
  predicate: (snapshot: TeamSnapshot) => boolean,
): Promise<TeamSnapshot> {
  const limit = Date.now() + 7000;
  while (Date.now() < limit) {
    const snap = peer.snapshots.at(-1);
    if (snap && predicate(snap)) return snap;
    await new Promise((resolve) => setTimeout(resolve, 8));
  }
  throw new Error('La vista no convergió a tiempo.');
}

export function command(
  peer: Peer,
  action: TeamAction,
  fields: Partial<TeamCommandInput> = {},
): TeamCommandInput {
  const snap = peer.latest();
  return {
    v: 2,
    code: snap.table.code,
    expectedSeq: snap.seq,
    commandId: randomUUID(),
    action,
    ...fields,
  };
}

export async function send(
  peer: Peer,
  action: TeamAction,
  peers: Peer[],
): Promise<number> {
  const response = await ack<ActionAck>(
    peer.socket,
    'mesa:accion',
    command(peer, action),
  );
  expect(response.ok, response.error).toBe(true);
  const seq = response.seq!;
  await Promise.all(
    peers.map((peer) => waitFor(peer, (snap) => snap.seq >= seq)),
  );
  return seq;
}

export function bySeat(peers: Peer[], seat: SeatId | null): Peer {
  const peer = peers.find((player) => player.latest().me.seat === seat);
  if (!peer) throw new Error('No hay socket para el actor.');
  return peer;
}

export async function dbTable(stack: TestStack, code: string) {
  const [row] = await stack.handle.db
    .select()
    .from(tables)
    .where(eq(tables.code, code));
  expect(row).toBeDefined();
  return row;
}

export async function dbSeats(stack: TestStack, code: string) {
  const table = await dbTable(stack, code);
  return stack.handle.db
    .select()
    .from(tableSeats)
    .where(eq(tableSeats.tableId, table.id))
    .orderBy(tableSeats.seat);
}

export async function playingTable(
  stack: TestStack,
  capacity: TeamCapacity,
  peers: Peer[],
) {
  const next: Peer[] = [];
  for (let i = 0; i < capacity; i++) {
    const identity = await guest(stack, `Jugador de equipos ${i}`);
    const peer = await connectPeer(stack, identity);
    peers.push(peer);
    next.push(peer);
  }
  const code = await teamTable(stack, next[0].identity, capacity);
  for (let i = 0; i < capacity; i++)
    await joinPeer(
      next[i],
      code,
      i === 0 ? undefined : i % 2 === 0 ? 'A' : 'B',
    );
  await Promise.all(
    next.map((peer) =>
      waitFor(peer, (snap) => snap.table.status === 'playing'),
    ),
  );
  return { code, next };
}

export const disconnectPeers = (peers: Peer[]) =>
  peers.splice(0).forEach(({ socket }) => socket.disconnect());
