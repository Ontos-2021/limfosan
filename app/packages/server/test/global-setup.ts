import { createDb, migrateDb } from '../src/db/client.js';
import { ensureDatabase } from '../src/db/ensure.js';
import { testDatabaseUrl } from './test-database.js';

/** Aplica migraciones en la base descartable de la corrida. */
export default async function globalSetup(): Promise<void> {
  const url = testDatabaseUrl();
  await ensureDatabase(url);
  const handle = createDb(url);
  try {
    await migrateDb(handle.db);
  } finally {
    await handle.pool.end();
  }
}
