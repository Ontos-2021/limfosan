import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from '@playwright/test';

const preview = new URL('http://127.0.0.1:5179');

async function startPreviewProxy() {
  const server = createServer((req, res) => {
    const headers = [...req.rawHeaders];
    for (let index = 0; index < headers.length; index += 2) {
      if (headers[index].toLowerCase() === 'host')
        headers[index + 1] = preview.host;
    }
    const upstream = httpRequest(
      preview,
      {
        method: req.method,
        path: req.url,
        headers,
        agent: false,
      },
      (response) => {
        res.writeHead(
          response.statusCode!,
          response.statusMessage,
          response.rawHeaders,
        );
        response.on('error', (err) => res.destroy(err));
        response.pipe(res);
      },
    );
    upstream.on('error', (err) => {
      if (res.destroyed) return;
      if (res.headersSent) res.destroy(err);
      else {
        res.writeHead(502);
        res.end(err.message);
      }
    });
    res.once('close', () => {
      if (!res.writableFinished) upstream.destroy();
    });
    req.pipe(upstream);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  let closed: Promise<void> | undefined;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () =>
      (closed ??= new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      })),
  };
}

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

test('C14 · CPU y Moderna siguen disponibles offline con el SW de producción', async ({
  browserName,
  page,
  context,
}) => {
  // WebKit puede abortar la navegación offline antes de consultar el SW.
  const proxy = browserName === 'webkit' ? await startPreviewProxy() : null;
  const url = (proxy?.origin ?? preview.origin) + '/?seed=101';
  try {
    await page.goto(url);
    await expect(page.locator('.skin-toggle')).toHaveText('Moderna');
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
    });
    await expect
      .poll(() =>
        page.evaluate(() => Boolean(navigator.serviceWorker.controller)),
      )
      .toBe(true);
    const info = await page.evaluate(async () => {
      const health = await fetch('/api/health').then((response) =>
        response.json(),
      );
      const socket = await fetch('/socket.io/?EIO=4&transport=polling');
      const entries = (
        await Promise.all(
          (await caches.keys()).map(async (key) =>
            (await (await caches.open(key)).keys()).map(
              (request) => new URL(request.url).pathname,
            ),
          ),
        )
      ).flat();
      return { health, socketStatus: socket.status, entries };
    });
    expect(info.health.app).toBe('truquito');
    expect(info.socketStatus).toBe(200);
    expect(info.entries).toContain('/cards/moderna/dorso.webp');
    expect(
      info.entries.some(
        (path) => path.startsWith('/api/') || path.startsWith('/socket.io/'),
      ),
    ).toBe(false);

    if (proxy) {
      await proxy.close();
      await expect(fetch(url)).rejects.toHaveProperty(
        'cause.code',
        'ECONNREFUSED',
      );
    } else {
      await context.setOffline(true);
    }
    await page.reload();
    await expect(page.locator('.skin-toggle')).toHaveText('Moderna');
    const response = await page.evaluate(async () => {
      const asset = await fetch('/cards/moderna/1-espada.webp');
      return {
        status: asset.status,
        bytes: (await asset.arrayBuffer()).byteLength,
      };
    });
    expect(response.status).toBe(200);
    expect(response.bytes).toBeGreaterThan(1000);
    await page
      .getByRole('button', { name: /Jugar online con un amigo/ })
      .click();
    await page
      .getByRole('button', { name: /Volver a jugar contra la CPU/ })
      .click();
    const select = page.getByRole('button', { name: /Seleccionar/ }).first();
    await expect(select).toBeEnabled();
    await select.click();
    await page.getByRole('button', { name: 'Jugar carta' }).click();
    await expect(page.locator('.trick-played').first()).toBeVisible();
  } finally {
    if (proxy) await proxy.close();
    else await context.setOffline(false);
  }
});
