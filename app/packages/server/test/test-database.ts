/** Acepta solo destinos explícitos en una instancia local descartable. */
export function isolatedDatabase(
  value: string | undefined,
  envName: string,
  names: readonly string[],
): URL {
  let url: URL;
  try {
    url = new URL(value ?? '');
  } catch {
    throw new Error(
      `Definí ${envName} con una URL de PostgreSQL local de pruebas.`,
    );
  }
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    url.hostname !== '127.0.0.1' ||
    !url.port ||
    !names.includes(url.pathname.slice(1)) ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      `${envName} requiere 127.0.0.1, puerto explícito y una base de pruebas de esta suite.`,
    );
  }
  return url;
}

export const testDatabaseUrl = () =>
  isolatedDatabase(process.env['TEST_DATABASE_URL'], 'TEST_DATABASE_URL', [
    'truco_test',
  ]).toString();

export function e2eDatabaseUrl() {
  const url = isolatedDatabase(process.env['DATABASE_URL'], 'DATABASE_URL', [
    'truco_test',
    'truco_e2e',
  ]);
  url.pathname = '/truco_e2e';
  return url.toString();
}
