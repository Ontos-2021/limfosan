import { readdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

// Backend a proxear: por defecto :3000; los tests E2E usan otro puerto
// (E2E_BACKEND) porque el 3000 puede estar ocupado en la máquina.
const backend = process.env['E2E_BACKEND'] ?? 'http://localhost:3000';

/**
 * La baraja clásica (public/cards/*.png) no tiene licencia verificada: se usa
 * solo en desarrollo y nunca sale en el build.
 */
function sinBarajaClasica(): Plugin {
  let cards = '';
  return {
    name: 'sin-baraja-clasica',
    apply: 'build',
    configResolved(config) {
      cards = resolve(config.root, config.build.outDir, 'cards');
    },
    writeBundle() {
      for (const file of readdirSync(cards)) {
        if (/\.(png|md)$/.test(file)) rmSync(resolve(cards, file));
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), sinBarajaClasica()],
  preview: { cors: false },
  server: {
    port: 5173,
    proxy: {
      // En desarrollo el backend corre en :3000; en producción lo sirve él mismo.
      '/api': backend,
      '/socket.io': { target: backend, ws: true },
    },
  },
});
