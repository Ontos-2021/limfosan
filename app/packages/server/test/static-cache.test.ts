import { describe, expect, it } from 'vitest';
import { cacheControlFor } from '../src/static-cache.js';

describe('cacheControlFor', () => {
  it('assets con hash de Vite: inmutables por un año', () => {
    expect(cacheControlFor('/srv/web/dist/assets/index-AbC123xy.js')).toBe(
      'public, max-age=31536000, immutable',
    );
  });

  it('index.html, service worker y manifest: siempre revalidar', () => {
    for (const f of ['index.html', 'sw.js', 'manifest.webmanifest']) {
      expect(cacheControlFor(`/srv/web/dist/${f}`)).toBe('no-cache');
    }
  });

  it('resto de archivos públicos (cartas, íconos): un día', () => {
    expect(cacheControlFor('/srv/web/dist/cards/1-espada.png')).toBe(
      'public, max-age=86400',
    );
    expect(cacheControlFor('/srv/web/dist/icons/icon-192.png')).toBe(
      'public, max-age=86400',
    );
  });

  it('funciona con separadores de Windows', () => {
    expect(cacheControlFor('C:\\web\\dist\\assets\\a-1.css')).toBe(
      'public, max-age=31536000, immutable',
    );
  });
});
