/**
 * Cache-Control para el frontend compilado.
 * - /assets/*: nombres con hash de Vite → inmutables.
 * - index.html, sw.js, manifest: siempre revalidar (si no, un SW viejo
 *   o un index viejo dejan a los jugadores con una versión rota).
 * - Resto (cartas, íconos): un día.
 */
const NO_CACHE = new Set(['index.html', 'sw.js', 'manifest.webmanifest']);

export function cacheControlFor(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  if (NO_CACHE.has(base)) return 'no-cache';
  if (normalized.includes('/assets/')) {
    return 'public, max-age=31536000, immutable';
  }
  return 'public, max-age=86400';
}
