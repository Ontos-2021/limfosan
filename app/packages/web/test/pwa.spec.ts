import { expect, test } from '@playwright/test';

test('el documento enlaza un manifest válido e íconos', async ({
  page,
  request,
}) => {
  await page.goto('/');
  const href = await page.locator('link[rel="manifest"]').getAttribute('href');
  expect(href).toBe('/manifest.webmanifest');

  const res = await request.get('/manifest.webmanifest');
  expect(res.ok()).toBe(true);
  const m = await res.json();
  expect(m.name).toBe('Truquemos');
  expect(m.short_name).toBe('Truquemos');
  expect(m.start_url).toBe('/');
  expect(m.display).toBe('standalone');
  expect(m.lang).toBe('es');
  const sizes = m.icons.map((i: { sizes: string }) => i.sizes);
  expect(sizes).toEqual(expect.arrayContaining(['192x192', '512x512']));
  for (const icon of m.icons as { src: string }[]) {
    const r = await request.get(icon.src);
    expect(r.ok(), icon.src).toBe(true);
  }

  const apple = await page
    .locator('link[rel="apple-touch-icon"]')
    .getAttribute('href');
  expect((await request.get(apple!)).ok()).toBe(true);
});

test('el nombre visible es Truquemos', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveTitle(/Truquemos/);
  await expect(
    page.getByRole('link', { name: 'Truquemos, inicio' }),
  ).toContainText('truquemos.');
  // El encabezado entra en el ancho del teléfono. Se compara con el viewport
  // configurado: en móvil window.innerWidth crece con el contenido.
  const help = await page
    .getByRole('button', { name: 'Cómo jugar' })
    .boundingBox();
  expect(help!.x + help!.width).toBeLessThanOrEqual(
    page.viewportSize()!.width - 8,
  );
});

test('sw.js existe y no intercepta API ni sockets', async ({ request }) => {
  const res = await request.get('/sw.js');
  expect(res.ok()).toBe(true);
  const src = await res.text();
  expect(src).toContain("'/api/'");
  expect(src).toContain("'/socket.io/'");
});
