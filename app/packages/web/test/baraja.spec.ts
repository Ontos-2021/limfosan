import { expect, test, type Page } from '@playwright/test';

// Partida determinista: ?seed=7 reparte 10 de oros, 2 de espadas y 10 de copas.
async function gotoSeed(page: Page) {
  await page.route('**/api/health', (route) =>
    route.fulfill({ json: { app: 'truquito', status: 'ok', version: 'test' } }),
  );
  await page.goto('/?seed=7');
}

const face = (page: Page, name: string) =>
  page
    .getByRole('button', { name: `Seleccionar ${name}`, exact: true })
    .locator('.card-face');
const toggle = (page: Page) => page.locator('.skin-toggle');

test('por defecto se juega con la baraja moderna', async ({
  page,
  request,
}) => {
  await gotoSeed(page);
  await expect(toggle(page)).toHaveText('Moderna');

  for (const [name, file, rank] of [
    ['10 de oros', '10-oro', '10'],
    ['10 de copas', '10-copa', '10'],
  ] as const) {
    const card = face(page, name);
    await expect(card).toHaveAttribute('aria-label', name);
    // La imagen no trae número: el índice va en las dos esquinas.
    await expect(card.locator('text')).toHaveText([rank, rank]);
    await expect(card.locator('image')).toHaveAttribute(
      'href',
      `/cards/moderna/${file}.webp`,
    );
  }

  const two = face(page, '2 de espadas');
  await expect(two).toHaveAttribute('aria-label', '2 de espadas');
  await expect(two.locator('image')).toHaveCount(0);

  await expect(page.locator('.card-back').first()).toHaveCSS(
    'background-image',
    /\/cards\/moderna\/dorso\.webp/,
  );

  for (const suit of ['oro', 'copa', 'espada', 'basto']) {
    for (const rank of [1, 10, 11, 12]) {
      const url = `/cards/moderna/${rank}-${suit}.webp`;
      const res = await request.get(url);
      expect(res.headers()['content-type'], url).toBe('image/webp');
    }
  }
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(page.viewportSize()!.width);
});

test('el botón alterna a la baraja propia y la preferencia persiste', async ({
  page,
}) => {
  await gotoSeed(page);
  await toggle(page).click();
  await expect(toggle(page)).toHaveText('Propia');
  await page.reload();
  await expect(toggle(page)).toHaveText('Propia');
  await expect(face(page, '10 de oros')).toHaveAttribute(
    'aria-label',
    '10 de oros',
  );
  await expect(page.locator('.card-face image')).toHaveCount(0);
  await expect(page.locator('.card-back').first()).not.toHaveCSS(
    'background-image',
    /dorso/,
  );
});
