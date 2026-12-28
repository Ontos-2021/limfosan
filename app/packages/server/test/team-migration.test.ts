import { randomUUID } from 'node:crypto';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyAction,
  createMatch,
  type MatchState,
} from '@limfosan/juego-truco';
import type { JoinResult } from '@limfosan/shared';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq } from 'drizzle-orm';
import { Client } from 'pg';
import { expect, it } from 'vitest';
import { createSession } from '../src/auth/sessions.js';
import { closeDb, createDb, games } from '../src/db/index.js';
import { ensureDatabase } from '../src/db/ensure.js';
import { startTestStack, testConfig, type TestStack } from './helpers.js';
import * as teams from './team-fixtures.js';
import { testDatabaseUrl } from './test-database.js';

it('C11 · migra solamente una base sintética v1 y recupera espera, canto y fin', async () => {
  const base = new URL(testDatabaseUrl());
  const database =
    'truco_migration_' + randomUUID().replaceAll('-', '').slice(0, 16);
  base.pathname = '/' + database;
  const folder = await mkdtemp(join(tmpdir(), 'truco-migrations-'));
  const source = fileURLToPath(new URL('../drizzle/', import.meta.url));
  let stack: TestStack | undefined;
  let created = false;
  const peers: teams.Peer[] = [];
  try {
    await ensureDatabase(base.toString());
    created = true;
    const legacy = createDb(base.toString());
    const identities: teams.TeamGuest[] = [];
    const original = createMatch(101);
    const pending = applyAction(original, 'p0', { type: 'truco' });
    const won = applyAction(
      applyAction({ ...createMatch(303), scores: { p0: 29, p1: 0 } }, 'p0', {
        type: 'truco',
      }),
      'p1',
      { type: 'noQuiero' },
    );
    const matches = [
      {
        code: 'OLD001',
        status: 'waiting',
        state: null,
        id: randomUUID(),
        seed: 0,
      },
      {
        code: 'OLD002',
        status: 'playing',
        state: pending,
        id: randomUUID(),
        seed: 101,
      },
      {
        code: 'OLD003',
        status: 'finished',
        state: won,
        id: randomUUID(),
        seed: 303,
      },
    ];
    const priorGame: { code: string; state: MatchState }[] = [];
    try {
      await mkdir(join(folder, 'meta'));
      await copyFile(
        join(source, '0000_init.sql'),
        join(folder, '0000_init.sql'),
      );
      const journal = JSON.parse(
        await readFile(join(source, 'meta', '_journal.json'), 'utf8'),
      );
      await writeFile(
        join(folder, 'meta', '_journal.json'),
        JSON.stringify({ ...journal, entries: journal.entries.slice(0, 1) }),
      );
      await migrate(legacy.db, { migrationsFolder: folder });
      for (const name of ['Invitado legado A', 'Invitado legado B']) {
        const user = await legacy.pool.query<{ id: string }>(
          'INSERT INTO users (display_name) VALUES ($1) RETURNING id',
          [name],
        );
        const userId = user.rows[0].id;
        const session = await createSession(legacy.db, userId, 1, null);
        identities.push({
          userId,
          csrf: session.csrfToken,
          cookie: 'mesa_sid=' + session.session.id,
        });
      }
      for (const match of matches) {
        await legacy.pool.query(
          'INSERT INTO tables (id,code,status,host_user_id,rematch_votes) VALUES ($1,$2,$3,$4,$5)',
          [
            match.id,
            match.code,
            match.status,
            identities[0].userId,
            JSON.stringify(match.status === 'finished' ? ['p0'] : []),
          ],
        );
        for (const [index, identity] of identities.entries()) {
          if (match.status !== 'waiting' || index === 0)
            await legacy.pool.query(
              'INSERT INTO table_seats (table_id,seat,user_id) VALUES ($1,$2,$3)',
              [match.id, 'p' + index, identity.userId],
            );
        }
        if (match.state) {
          const version = match.status === 'finished' ? 2 : 1;
          const result =
            match.status === 'finished'
              ? {
                  winner: 'p0',
                  scores: won.scores,
                  reason: 'puntos',
                  bySeat: 'p1',
                }
              : null;
          await legacy.pool.query(
            'INSERT INTO games (table_id,state,seed,version,result) VALUES ($1,$2,$3,$4,$5)',
            [
              match.id,
              JSON.stringify(match.state),
              match.seed,
              version,
              result && JSON.stringify(result),
            ],
          );
          for (let seq = 1; seq <= version; seq++) {
            await legacy.pool.query(
              'INSERT INTO game_events (table_id,seq,command_id,actor,action) VALUES ($1,$2,$3,$4,$5)',
              [
                match.id,
                seq,
                randomUUID(),
                seq === 1 ? 'p0' : 'p1',
                JSON.stringify({ type: seq === 1 ? 'truco' : 'noQuiero' }),
              ],
            );
          }
          priorGame.push({ code: match.code, state: match.state });
        }
      }
    } finally {
      await closeDb(legacy);
    }
    const config = testConfig({ DATABASE_URL: base.toString() });
    stack = await startTestStack(config);
    const looking = await teams.connectPeer(stack, identities[0]);
    peers.push(looking);
    const oldWait = await teams.ack<JoinResult>(looking.socket, 'mesa:unirse', {
      code: 'OLD001',
    });
    expect(oldWait.snapshot).toMatchObject({
      v: 1,
      table: { status: 'waiting' },
      hand: { myCards: [] },
    });
    expect((await teams.dbTable(stack, 'OLD001')).capacity).toBe(2);
    expect((await teams.dbSeats(stack, 'OLD001'))[0].reservedUntil).toBeNull();

    for (const entry of priorGame) {
      stack.manager.clearMemoryForTests();
      const reply = await teams.ack<JoinResult>(looking.socket, 'mesa:unirse', {
        code: entry.code,
      });
      expect(reply.ok).toBe(true);
      expect(reply.snapshot).toMatchObject({
        v: 1,
        scores: entry.state.scores,
        hand: {
          myCards: entry.state.hand.hands.p0,
          pending: entry.state.hand.pending,
        },
      });
    }
    const oldEnd = await teams.ack<JoinResult>(looking.socket, 'mesa:unirse', {
      code: 'OLD003',
    });
    expect(oldEnd.snapshot?.rematch.votes).toEqual(['p0']);
    expect(oldEnd.snapshot?.result?.winner).toBe('p0');
    const oldId = (await teams.dbTable(stack, 'OLD002')).id;
    const [before] = await stack.handle.db
      .select()
      .from(games)
      .where(eq(games.tableId, oldId));
    expect(before.state).toEqual(pending);
    await stack.handle.db
      .update(games)
      .set({ rulesVersion: 'v99' })
      .where(eq(games.tableId, oldId));
    stack.manager.clearMemoryForTests();
    const unknown = await teams.ack<JoinResult>(looking.socket, 'mesa:unirse', {
      code: 'OLD002',
    });
    expect(unknown).toMatchObject({
      ok: false,
      error: expect.stringContaining('Recargá'),
    });
    const [stored] = await stack.handle.db
      .select()
      .from(games)
      .where(eq(games.tableId, oldId));
    expect(stored).toEqual({ ...before, rulesVersion: 'v99' });
  } finally {
    teams.disconnectPeers(peers);
    await stack?.close();
    await rm(folder, { recursive: true, force: true });
    if (created) {
      base.pathname = '/postgres';
      const admin = new Client({ connectionString: base.toString() });
      await admin.connect();
      try {
        await admin.query(`DROP DATABASE "${database}"`);
      } finally {
        await admin.end();
      }
    }
  }
});
