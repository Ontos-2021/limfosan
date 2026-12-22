// Genera los PNG de la PWA desde public/icons/icon.svg usando Playwright
// (ya es devDependency). Uso: node scripts/gen-icons.mjs
// El fondo verde rellena las esquinas: maskable e iOS exigen imagen a sangre.
import { readFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';

const svg = await readFile(
  new URL('../public/icons/icon.svg', import.meta.url),
  'utf8',
);
const targets = [
  ['icon-192.png', 192],
  ['icon-512.png', 512],
  ['apple-touch-icon.png', 180],
];
const browser = await chromium.launch();
for (const [name, size] of targets) {
  const page = await browser.newPage({
    viewport: { width: size, height: size },
  });
  await page.setContent(
    `<html><body style="margin:0;background:#204b3d">${svg.replace('<svg ', `<svg width="${size}" height="${size}" `)}</body></html>`,
  );
  await page.screenshot({
    path: new URL(`../public/icons/${name}`, import.meta.url).pathname,
    omitBackground: false,
  });
  await page.close();
}
await browser.close();
console.log('ok:', targets.map(([n]) => n).join(', '));
