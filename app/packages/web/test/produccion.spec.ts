import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

// Contra el build de producción (ver el webServer en 5179): la baraja clásica
// no tiene licencia verificada y no puede publicarse.
test.use({ baseURL: 'http://127.0.0.1:5179' });

test('el build publica la baraja moderna y ningún PNG de la clásica', () => {
  const dir = fileURLToPath(new URL('../dist/cards/', import.meta.url));
  const files = readdirSync(dir, { recursive: true }).map(String);
  expect(files.filter((f) => f.endsWith('.webp'))).toHaveLength(17);
  expect(files.filter((f) => /\.(png|md)$/.test(f))).toEqual([]);
});

test('el botón solo alterna Moderna y Propia, y recuerda la elección', async ({
  page,
}) => {
  await page.goto('/');
  const toggle = page.locator('.skin-toggle');
  await expect(toggle).toHaveText('Moderna');
  await toggle.click();
  await expect(toggle).toHaveText('Propia');
  await page.reload();
  await expect(toggle).toHaveText('Propia');
  await expect(toggle).toHaveAccessibleName(
    'Baraja propia. Cambiar a la baraja moderna',
  );
  await toggle.click();
  await expect(toggle).toHaveText('Moderna');
});

for (const saved of ['png', 'otra-cosa']) {
  test(`una preferencia guardada «${saved}» pasa a moderna`, async ({
    page,
  }) => {
    await page.addInitScript(
      (value) => localStorage.setItem('mesa-skin', value),
      saved,
    );
    await page.goto('/');
    await expect(page.locator('.skin-toggle')).toHaveText('Moderna');
    await expect(page.locator('img.card-face')).toHaveCount(0);
  });
}
