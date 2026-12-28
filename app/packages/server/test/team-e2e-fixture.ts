import { createDb, closeDb } from '../src/db/client.js';
import { setFlag } from '../src/flags.js';
import { e2eDatabaseUrl } from './test-database.js';

/** Prepara el flag en la base descartable que arrancó Playwright. */
export async function enableE2eTeams(): Promise<void> {
  const handle = createDb(e2eDatabaseUrl());
  try {
    await setFlag(handle.db, 'team_tables', true, null);
  } finally {
    await closeDb(handle);
  }
}
