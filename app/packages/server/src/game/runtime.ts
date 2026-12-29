import { randomInt } from 'node:crypto';
import type { DbHandle } from '../db/index.js';
import { tables } from '../db/index.js';

export class ManagerError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function outdatedTable(): ManagerError {
  return new ManagerError(
    'version_mesa',
    'No se puede abrir esta versión de la mesa. Recargá la página.',
  );
}

export function missingTable(): ManagerError {
  return new ManagerError('mesa_no_existe', 'Esa mesa no existe.');
}

export function noSeat(): ManagerError {
  return new ManagerError('sin_asiento', 'Primero unite a una mesa.');
}

export function invalidSession(): ManagerError {
  return new ManagerError(
    'sesion_vencida',
    'Tu sesión venció. Recargá la página.',
  );
}

export async function withTableLock<T>(
  owner: { chain: Promise<void> },
  fn: () => Promise<T>,
): Promise<T> {
  const run = owner.chain.then(fn);
  owner.chain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export function randomTableCode(): string {
  return Array.from(
    { length: 6 },
    () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)],
  ).join('');
}

/** Una colisión de código no deja una transacción de Postgres abortada. */
export async function insertTable(
  db: Pick<DbHandle['db'], 'insert'>,
  values: Omit<typeof tables.$inferInsert, 'code'>,
) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const [row] = await db
      .insert(tables)
      .values({ ...values, code: randomTableCode() })
      .onConflictDoNothing({ target: tables.code })
      .returning();
    if (row) return row;
  }
  throw new Error('No se pudo generar un código de mesa único.');
}
