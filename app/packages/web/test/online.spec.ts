import {
  buildDeck,
  cardId,
  cardLabel,
  seatLabel,
  tableOrder,
} from '@limfosan/juego-truco';
import type { Team, TeamAction, TeamSnapshot } from '@limfosan/shared';
import { enableE2eTeams } from '../../server/test/team-e2e-fixture.js';
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
  type TestInfo,
  type WebSocketRoute,
} from '@playwright/test';

test.setTimeout(90000);

/** Dos navegadores reales contra el backend E2E (ver playwright.config.ts). */
async function twoPages(browser: Browser): Promise<[Page, Page]> {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();
  return [pageA, pageB];
}

async function closePages(pages: Page[]): Promise<void> {
  for (const page of pages) {
    await page
      .context()
      .close()
      .catch(() => undefined);
  }
}

function selects(page: Page) {
  return page.getByRole('button', { name: /Seleccionar/ });
}

function scoreLabel(page: Page) {
  return page.getByRole('region', { name: /Marcador/ });
}

/** Puntajes como [míos, del rival] según la perspectiva de cada página. */
async function scores(page: Page): Promise<[number, number]> {
  const label = (await scoreLabel(page).getAttribute('aria-label')) ?? '';
  const match = /(\d+), .* (\d+), a 30 puntos/.exec(label);
  if (!match) throw new Error(`marcador ilegible: ${label}`);
  return [Number.parseInt(match[1], 10), Number.parseInt(match[2], 10)];
}

async function playFirstCard(page: Page): Promise<void> {
  await selects(page).first().click();
  await page.getByRole('button', { name: 'Jugar carta' }).click();
}

/** A crea la mesa desde el lobby y devuelve el código. */
async function createTable(page: Page): Promise<string> {
  await page.goto('/');
  await page.getByRole('button', { name: /Jugar online con un amigo/ }).click();
  await page.getByRole('button', { name: 'Crear mesa', exact: true }).click();
  const heading = page.getByRole('heading', { name: 'Esperando rival…' });
  await expect(heading).toBeVisible({ timeout: 15000 });
  const eyebrow = await page
    .locator('.felt .eyebrow')
    .filter({ hasText: 'MESA' })
    .first()
    .textContent();
  const code = /MESA ([A-Z0-9]{6})/.exec(eyebrow ?? '')?.[1];
  if (!code) throw new Error('sin código de mesa');
  return code;
}

test('dos navegadores juegan una mano completa online', async ({ browser }) => {
  const [pageA, pageB] = await twoPages(browser);
  try {
    const code = await createTable(pageA);
    await pageB.goto(`/?mesa=${code}`);

    // Ambos ven la partida en curso; sale A (mano).
    await expect(
      pageA.getByRole('button', { name: /Seleccionar/ }).first(),
    ).toBeEnabled({ timeout: 15000 });
    await expect(pageB.getByText('Turno de', { exact: false })).toBeVisible({
      timeout: 15000,
    });

    // A juega; B ve la carta sobre la mesa.
    await playFirstCard(pageA);
    await expect(pageB.locator('.trick.trick-played')).toHaveCount(1, {
      timeout: 10000,
    });

    // B responde; A ve la baza completa.
    await expect(selects(pageB).first()).toBeEnabled({ timeout: 10000 });
    await playFirstCard(pageB);
    await expect(
      pageA.locator('.trick.trick-played svg, .trick.trick-played img').first(),
    ).toBeVisible({
      timeout: 10000,
    });

    // Terminan la mano jugando; el marcador cambia en ambos.
    const before = await scoreLabel(pageA).getAttribute('aria-label');
    for (let i = 0; i < 8; i++) {
      const label = await scoreLabel(pageA).getAttribute('aria-label');
      if (label !== before) break;
      for (const page of [pageA, pageB]) {
        if ((await selects(page).count()) === 0) continue;
        if (
          !(await selects(page)
            .first()
            .isEnabled()
            .catch(() => false))
        )
          continue;
        await playFirstCard(page);
        await page.waitForTimeout(400);
      }
    }
    const after = await scores(pageA);
    const afterB = await scores(pageB);
    expect(after[0] + after[1]).toBeGreaterThan(0);
    expect(afterB).toEqual([after[1], after[0]]);
  } finally {
    await closePages([pageA, pageB]);
  }
});

test('mazo online termina la mano y suma al rival', async ({ browser }) => {
  const [pageA, pageB] = await twoPages(browser);
  try {
    const code = await createTable(pageA);
    await pageB.goto(`/?mesa=${code}`);
    await expect(selects(pageA).first()).toBeEnabled({ timeout: 15000 });

    await pageA
      .getByRole('button', { name: 'Ir al mazo', exact: true })
      .click();
    const dialog = pageA.getByRole('dialog');
    await expect(dialog.getByText('+1', { exact: false })).toBeVisible();
    await dialog
      .getByRole('button', { name: 'Ir al mazo', exact: true })
      .click();

    await expect(scoreLabel(pageA)).toHaveAttribute(
      'aria-label',
      /Marcador: .* 0, .* 1, a 30 puntos/,
      { timeout: 10000 },
    );
    await expect(scoreLabel(pageB)).toHaveAttribute(
      'aria-label',
      /Marcador: .* 1, .* 0, a 30 puntos/,
      { timeout: 10000 },
    );
  } finally {
    await closePages([pageA, pageB]);
  }
});

test('recargar a mitad de partida recupera la misma mano', async ({
  browser,
}) => {
  const [pageA, pageB] = await twoPages(browser);
  try {
    const code = await createTable(pageA);
    await pageB.goto(`/?mesa=${code}`);
    await expect(selects(pageA).first()).toBeEnabled({ timeout: 15000 });
    await playFirstCard(pageA);
    await expect(selects(pageB).first()).toBeEnabled({ timeout: 10000 });

    const handBefore = await selects(pageB).allTextContents();
    await pageB.reload();
    await expect(selects(pageB).first()).toBeEnabled({ timeout: 15000 });
    const handAfter = await selects(pageB).allTextContents();
    expect(handAfter).toEqual(handBefore);

    // Y la partida sigue: B juega y A lo ve.
    await playFirstCard(pageB);
    await expect(pageA.locator('.trick.trick-played')).toHaveCount(1, {
      timeout: 10000,
    });
  } finally {
    await closePages([pageA, pageB]);
  }
});

test('abandono, revancha y mesa nueva entre ambos', async ({ browser }) => {
  const [pageA, pageB] = await twoPages(browser);
  try {
    const code = await createTable(pageA);
    await pageB.goto(`/?mesa=${code}`);
    await expect(selects(pageA).first()).toBeEnabled({ timeout: 15000 });

    const greeting = '¡Buena mano!';
    await pageB.getByRole('button', { name: `Decir «${greeting}»` }).click();
    await expect(pageA.getByText(greeting, { exact: true })).toBeVisible();

    // B sale a mitad de partida desde la app: A ve el fin por abandono.
    await pageB.getByRole('button', { name: /^Salir/ }).click();
    const finA = pageA.getByRole('dialog', { name: 'Fin de la partida' });
    await expect(finA).toBeVisible({ timeout: 15000 });
    await expect(finA.getByText(/abandonó/)).toBeVisible();

    // A pide revancha; B vuelve con el código viejo y también vota.
    await finA.getByRole('button', { name: /Pedir revancha/ }).click();
    await expect(finA.getByText(/Esperando al rival/)).toBeVisible();
    await pageB.goto(`/?mesa=${code}`);
    const finB = pageB.getByRole('dialog', { name: 'Fin de la partida' });
    await expect(finB).toBeVisible({ timeout: 15000 });
    await finB.getByRole('button', { name: /Pedir revancha/ }).click();

    // Ambos navegan a la mesa nueva y sigue el juego.
    await expect
      .poll(async () => new URL(pageA.url()).searchParams.get('mesa'), {
        timeout: 15000,
      })
      .not.toBe(code);
    await expect
      .poll(async () => new URL(pageB.url()).searchParams.get('mesa'), {
        timeout: 15000,
      })
      .not.toBe(code);
    const codeA = new URL(pageA.url()).searchParams.get('mesa');
    const codeB = new URL(pageB.url()).searchParams.get('mesa');
    expect(codeA).toBe(codeB);
    await expect(scoreLabel(pageA)).toHaveAttribute(
      'aria-label',
      /Marcador: .* 0, .* 0, a 30 puntos/,
      { timeout: 15000 },
    );
    await expect(pageA.getByText(greeting, { exact: true })).toHaveCount(0);
    await pageA.getByRole('button', { name: `Decir «${greeting}»` }).click();
    await expect(pageB.getByText(greeting, { exact: true })).toBeVisible();
  } finally {
    await closePages([pageA, pageB]);
  }
});

for (const notice of ['con', 'sin'] as const) {
  test(`la revancha se recupera ${notice} aviso y al volver por el código anterior`, async ({
    browser,
  }) => {
    const [pageA, pageB] = await twoPages(browser);
    let upgraded = false;
    const joins: string[] = [];
    try {
      await pageB.routeWebSocket(
        /\/socket\.io\/.*transport=websocket/,
        (pageSocket) => {
          const server = pageSocket.connectToServer();
          pageSocket.onMessage((message) => {
            if (message === '5') upgraded = true;
            if (String(message).includes('"mesa:unirse"'))
              joins.push(String(message));
            server.send(message);
          });
          server.onMessage((message) => {
            if (
              notice === 'con' ||
              !String(message).includes('"mesa:revancha-lista"')
            )
              pageSocket.send(message);
          });
        },
      );
      const code = await createTable(pageA);
      await pageB.goto(`/?mesa=${code}`);
      await expect(selects(pageA).first()).toBeEnabled({ timeout: 15000 });
      await expect.poll(() => upgraded).toBe(true);

      await pageA.getByRole('button', { name: /^Salir/ }).click();
      const finB = pageB.getByRole('dialog', { name: 'Fin de la partida' });
      await expect(finB).toBeVisible({ timeout: 15000 });
      await pageA.goto(`/?mesa=${code}`);
      const finA = pageA.getByRole('dialog', { name: 'Fin de la partida' });
      await finA.getByRole('button', { name: /Pedir revancha/ }).click();
      await expect(finA.getByText(/Esperando al rival/)).toBeVisible();

      // A se va entre su voto y el último; B queda en la mesa nueva.
      await pageA.goto('about:blank');
      await finB.getByRole('button', { name: /Pedir revancha/ }).click();
      const mesa = (page: Page) => new URL(page.url()).searchParams.get('mesa');
      await expect.poll(() => mesa(pageB)).not.toBe(code);
      const next = mesa(pageB)!;
      await expect(scoreLabel(pageB)).toBeVisible();
      expect(joins.filter((message) => message.includes(next))).toHaveLength(1);

      // A vuelve por el código anterior y entra a esa misma mesa.
      await pageA.goto(`/?mesa=${code}`);
      await expect.poll(() => mesa(pageA)).toBe(next);
      await expect(selects(pageA).first()).toBeEnabled({ timeout: 15000 });
      await playFirstCard(pageA);
      await expect(pageB.locator('.trick.trick-played')).toHaveCount(1, {
        timeout: 10000,
      });
    } finally {
      await closePages([pageA, pageB]);
    }
  });
}

interface BrowserPlayer {
  context: BrowserContext;
  page: Page;
  snapshots: Map<string, TeamSnapshot>;
}

function observeTeamStates(player: BrowserPlayer) {
  // Observa los mensajes reales. Las jugadas se envían siempre por controles.
  const accept = (packet: string) => {
    if (!packet.startsWith('42["mesa:estado",')) return;
    const [, next] = JSON.parse(packet.slice(2)) as [string, TeamSnapshot];
    if (next.v !== 2) return;
    const last = player.snapshots.get(next.table.code);
    if (!last || next.revision >= last.revision)
      player.snapshots.set(next.table.code, next);
  };
  player.page.on('websocket', (ws) => {
    ws.on('framereceived', ({ payload }) => {
      if (typeof payload === 'string') accept(payload);
    });
  });
  player.page.on('response', (response) => {
    const url = new URL(response.url());
    if (
      url.pathname !== '/socket.io/' ||
      url.searchParams.get('transport') !== 'polling' ||
      response.request().method() !== 'GET'
    )
      return;
    void response
      .text()
      .then((body) => body.split('\x1e').forEach(accept))
      .catch(() => undefined);
  });
}

async function teamBrowsers(
  browser: Browser,
  count: number,
  info: TestInfo,
): Promise<BrowserPlayer[]> {
  const mobile = info.project.name.startsWith('mobile-');
  const size = mobile
    ? { width: 390, height: 844 }
    : { width: 1440, height: 900 };
  const { deviceScaleFactor, isMobile, hasTouch, userAgent } = info.project.use;
  return Promise.all(
    Array.from({ length: count }, async () => {
      const context = await browser.newContext({
        baseURL: info.project.use.baseURL,
        viewport: size,
        deviceScaleFactor,
        isMobile,
        hasTouch,
        userAgent,
        reducedMotion: 'reduce',
      });
      const player = {
        context,
        page: await context.newPage(),
        snapshots: new Map<string, TeamSnapshot>(),
      };
      observeTeamStates(player);
      return player;
    }),
  );
}

async function view(
  player: BrowserPlayer,
  code: string,
  condition: (state: TeamSnapshot) => boolean,
) {
  await expect
    .poll(
      () => {
        const current = player.snapshots.get(code);
        return current && condition(current);
      },
      // Las lecturas locales evitan acumular 100 ms por turno durante cientos de jugadas.
      { timeout: 12000, intervals: [5, 10, 20, 40, 80, 150] },
    )
    .toBe(true);
  return player.snapshots.get(code)!;
}

async function screenshotTeam(
  player: BrowserPlayer,
  info: TestInfo,
  label: string,
) {
  const size = player.page.viewportSize()!;
  await expect
    .poll(() =>
      player.page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    )
    .toBe(true);
  const intervals = await player.page
    .locator(
      '.team-score:visible, .team-turn:visible, .teams-felt:visible, .team-response:visible, .team-hand:visible',
    )
    .evaluateAll((elements) =>
      elements.map((element) => {
        const { top, bottom, width } = element.getBoundingClientRect();
        return { top, bottom, width };
      }),
    );
  for (let index = 0; index < intervals.length; index++) {
    expect(intervals[index].width).toBeGreaterThan(0);
    if (index > 0)
      expect(intervals[index].top).toBeGreaterThanOrEqual(
        intervals[index - 1].bottom,
      );
  }
  await player.page.screenshot({
    path: info.outputPath(`${label}-${size.width}x${size.height}.png`),
    fullPage: true,
    animations: 'disabled',
  });
}

async function expectTeamTextReflow(
  page: Page,
  region: 'Espera de la mesa' | 'Mesa de equipos',
  present: number,
) {
  const originalSize = page.viewportSize()!;
  const narrow = { width: 390, height: 844 };
  await page.setViewportSize(narrow);
  const originalFontSize = await page.evaluate(() => {
    const { style } = document.documentElement;
    const previous = style.fontSize;
    style.fontSize = '200%';
    return previous;
  });

  try {
    await expect(page.getByRole('region', { name: region })).toBeVisible();
    await expect(page.getByText('Nombre Muy Largo A1 2026')).toBeVisible();
    const presence = page.getByText('Presente', { exact: true });
    await expect(presence).toHaveCount(present);
    for (const label of await presence.all()) await expect(label).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
      .toBeLessThanOrEqual(narrow.width);

    const problems = await page.locator('.teams-shell').evaluate((shell) => {
      const boxes = shell.querySelectorAll(
        '.team-circle li, .team-roster li, .team-score > *, .team-turn > *, .team-play, .team-page-heading > *, .team-wait > :is(h2, p), .team-hand > :is(h2, p), .team-side > p, summary, button:not(.hand-card)',
      );
      const range = document.createRange();
      const measured: Array<{ box: Element; rect: DOMRect; text: string }> = [];
      const issues: string[] = [];
      for (const box of boxes) {
        const bounds = box.getBoundingClientRect();
        if (!bounds.width || !bounds.height) continue;
        const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const text = node.textContent?.trim();
          if (!text || !(node.parentElement instanceof HTMLElement)) continue;
          range.selectNodeContents(node);
          for (const rect of range.getClientRects()) {
            if (!rect.width || !rect.height) continue;
            if (rect.left < bounds.left - 1 || rect.right > bounds.right + 1)
              issues.push(`No cabe en ${box.tagName}: ${text}`);
            const overlap = measured.find(
              (other) =>
                other.box !== box &&
                Math.min(rect.right, other.rect.right) -
                  Math.max(rect.left, other.rect.left) >
                  1 &&
                Math.min(rect.bottom, other.rect.bottom) -
                  Math.max(rect.top, other.rect.top) >
                  2,
            );
            if (overlap)
              issues.push(`Se superponen «${text}» y «${overlap.text}».`);
            measured.push({ box, rect, text });
          }
        }
      }
      return issues;
    });
    expect(problems).toEqual([]);
  } finally {
    await page.evaluate((fontSize) => {
      document.documentElement.style.fontSize = fontSize;
    }, originalFontSize);
    await page.setViewportSize(originalSize);
  }
}

async function nameForTeam(page: Page, name: string) {
  await page.goto('/');
  await expect
    .poll(async () => {
      const response = await page.request.get('/api/auth/me');
      return response.status();
    })
    .toBe(200);
  const { csrfToken } = await (await page.request.get('/api/auth/me')).json();
  const named = await page.request.patch('/api/auth/me', {
    headers: { 'x-csrf-token': csrfToken },
    data: { displayName: name },
  });
  expect(named.ok()).toBeTruthy();
}

async function verifyTeamCards(players: BrowserPlayer[], code: string) {
  const originals = players.flatMap(
    (player) => player.snapshots.get(code)!.hand!.myCards,
  );
  expect(new Set(originals.map(cardId)).size).toBe(players.length * 3);
  for (const player of players) {
    const mine = new Set(player.snapshots.get(code)!.hand!.myCards.map(cardId));
    const hand = player.page.getByRole('region', { name: 'Tu mano' });
    await expect(hand.getByRole('button', { name: /Seleccionar/ })).toHaveCount(
      3,
    );
    const main = player.page.getByRole('main');
    const aria = await main.ariaSnapshot();
    const html = await main.innerHTML();
    for (const card of originals.filter((card) => !mine.has(cardId(card)))) {
      const pattern = new RegExp(
        `(?<![0-9])(?:${cardLabel(card)}|${cardId(card)})(?![a-z0-9])`,
        'i',
      );
      expect(aria).not.toMatch(pattern);
      expect(html).not.toMatch(pattern);
    }
  }
}

const teamActionOptions = { timeout: 5000 };

async function clickTeamAction(
  player: BrowserPlayer,
  action: TeamAction,
  keyboard: boolean,
) {
  if (action.type === 'play') {
    const card = buildDeck().find((card) => cardId(card) === action.card)!;
    const selection = player.page.getByRole('button', {
      name: `Seleccionar ${cardLabel(card)}`,
      exact: true,
    });
    await expect(selection).toBeEnabled();
    const confirm = player.page.getByRole('button', {
      name: 'Jugar carta',
      exact: true,
    });
    if (keyboard) {
      await expect(confirm).toBeDisabled();
      await selection.focus(teamActionOptions);
      await expect(selection).toBeFocused();
      await selection.press('Space', teamActionOptions);
    } else if (player.context.browser()?.browserType().name() === 'webkit') {
      await selection.tap(teamActionOptions);
    } else await selection.click(teamActionOptions);
    await expect(selection).toHaveAttribute('aria-pressed', 'true');
    await confirm.click(teamActionOptions);
    return;
  }
  const names: Partial<Record<TeamAction['type'], string>> = {
    truco: 'Truco',
    quiero: '¡Quiero!',
    quieroRetruco: 'Quiero y retruco',
    quieroValeCuatro: 'Quiero y vale cuatro',
    envido: 'Envido',
  };
  const name = names[action.type];
  if (!name) throw new Error('Acción de prueba sin control.');
  await player.page
    .getByRole('button', { name, exact: true })
    .click(teamActionOptions);
}

test.describe('C02/C06/C08/C09/C12/C13 · equipos en navegadores aislados', () => {
  test.beforeAll(enableE2eTeams);

  test('reconectar después de que otra pestaña liberó la plaza exige confirmar un equipo nuevo', async ({
    browser,
  }, info) => {
    const [hostPlayer, guestPlayer] = await teamBrowsers(browser, 2, info);
    const { page: host, context: hostContext } = hostPlayer;
    const { page: guest, context: guestContext } = guestPlayer;
    try {
      await nameForTeam(host, 'Titular de la mesa');
      await host
        .getByRole('button', { name: /Jugar online/ })
        .click(teamActionOptions);
      await host.getByRole('combobox', { name: 'Modalidad' }).selectOption('4');
      await host
        .getByRole('button', { name: 'Crear mesa', exact: true })
        .click(teamActionOptions);
      await expect(
        host.getByRole('heading', { name: 'Presentes 1/4' }),
      ).toBeVisible();
      const code = new URL(host.url()).searchParams.get('mesa')!;

      let transport: WebSocketRoute | undefined;
      let upgraded = false;
      await guest.routeWebSocket(
        /\/socket\.io\/.*transport=websocket/,
        (pageSocket) => {
          transport = pageSocket.connectToServer();
          const server = transport;
          pageSocket.onMessage((message) => {
            if (message === '5') upgraded = true;
            server.send(message);
          });
        },
      );
      await guest.goto(`/?mesa=${code}`);
      await guest
        .getByRole('radio', { name: /Equipo A/ })
        .check(teamActionOptions);
      await guest
        .getByRole('button', { name: 'Confirmar equipo' })
        .click(teamActionOptions);
      await expect(
        host.getByRole('heading', { name: 'Presentes 2/4' }),
      ).toBeVisible();
      await expect.poll(() => upgraded).toBe(true);
      await guest
        .getByRole('button', { name: 'Cambiar al equipo B' })
        .click(teamActionOptions);
      await expect(
        guest.getByRole('button', { name: 'Cambiar al equipo A' }),
      ).toBeEnabled();

      const tab = await guestContext.newPage();
      await tab.goto(`/?mesa=${code}`);
      await expect(
        tab.getByRole('heading', { name: 'Presentes 2/4' }),
      ).toBeVisible();
      await tab
        .getByRole('button', { name: 'Salir', exact: true })
        .click(teamActionOptions);
      await expect(
        host.getByRole('heading', { name: 'Presentes 1/4' }),
      ).toBeVisible();
      await transport!.close();
      await expect(
        guest.getByRole('heading', { name: 'Tomá asiento' }),
      ).toBeVisible();
      await expect(
        guest.getByRole('radio', { name: 'Equipo A · 1 lugar' }),
      ).toBeEnabled();
      await expect(
        guest.getByRole('radio', { name: 'Equipo B · 2 lugares' }),
      ).toBeEnabled();
      await expect(
        host.getByRole('heading', { name: 'Presentes 1/4' }),
      ).toBeVisible();
      await expect(
        guest.getByRole('button', { name: 'Confirmar equipo' }),
      ).toBeDisabled();
      await guest
        .getByRole('radio', { name: /Equipo B/ })
        .check(teamActionOptions);
      await guest
        .getByRole('button', { name: 'Confirmar equipo' })
        .click(teamActionOptions);
      await expect(
        host.getByRole('heading', { name: 'Presentes 2/4' }),
      ).toBeVisible();
    } finally {
      await Promise.all([hostContext.close(), guestContext.close()]);
    }
  });

  for (const capacity of [4, 6] as const) {
    test(`juegan ${capacity} sesiones desde el lobby hasta ganar por puntos y pedir revancha`, async ({
      browser,
    }, info) => {
      test.setTimeout(240_000);
      const players = await teamBrowsers(browser, capacity, info);
      const host = players[0];
      try {
        await nameForTeam(host.page, 'Nombre Muy Largo A1 2026');
        await host.page
          .getByRole('button', { name: /Jugar online/ })
          .click(teamActionOptions);
        const formats = host.page.getByRole('combobox', { name: 'Modalidad' });
        await expect(formats.locator('option')).toHaveText([
          '2 · duelo',
          '4 · parejas',
          '6 · tríos',
        ]);
        await expect(formats).toHaveValue('2');
        await formats.selectOption(String(capacity));
        await expect(
          host.page.getByRole('radio', { name: 'Equipo A' }),
        ).toBeChecked();
        await host.page
          .getByRole('button', { name: 'Crear mesa', exact: true })
          .click(teamActionOptions);
        const waiting = host.page.getByRole('heading', {
          name: `Presentes 1/${capacity}`,
        });
        await expect(waiting).toBeVisible({ timeout: 15000 });
        await expect(waiting).toHaveAttribute('aria-live', 'polite');
        const code = new URL(host.page.url()).searchParams.get('mesa')!;

        for (let index = 1; index < capacity; index++) {
          const player = players[index];
          const side: Team = index % 2 === 0 ? 'A' : 'B';
          if (index === 1) {
            await nameForTeam(player.page, 'Otro Nombre Muy Largo B1');
            await player.page
              .getByRole('button', { name: /Jugar online/ })
              .click(teamActionOptions);
            await player.page
              .getByLabel('Código de mesa')
              .fill(code.toLowerCase());
            await player.page
              .getByRole('button', { name: 'Unirse', exact: true })
              .click(teamActionOptions);
          } else await player.page.goto(`/?mesa=${code}`);
          const option = player.page.getByRole('radio', {
            name: new RegExp(`Equipo ${side}`),
          });
          await expect(option).toBeEnabled({ timeout: 15000 });
          await option.check(teamActionOptions);
          if (capacity === 6 && index === capacity - 1) {
            await expect(
              host.page.getByRole('heading', { name: 'Presentes 5/6' }),
            ).toBeVisible();
            await expect(
              host.page.getByText('Vacante', { exact: true }),
            ).toHaveCount(1);
            await screenshotTeam(host, info, 'espera');
            await expectTeamTextReflow(host.page, 'Espera de la mesa', 5);
          }
          await player.page
            .getByRole('button', { name: 'Confirmar equipo' })
            .click(teamActionOptions);
          if (index < capacity - 1) {
            await expect(
              host.page.getByRole('heading', {
                name: `Presentes ${index + 1}/${capacity}`,
              }),
            ).toBeVisible();
            await expect(
              host.page.getByRole('region', { name: 'Tu mano' }),
            ).toHaveCount(0);
          }
        }
        await Promise.all(
          players.map((player) =>
            view(player, code, (snap) => snap.table.status === 'playing'),
          ),
        );
        expect(
          new Set(players.map((player) => player.snapshots.get(code)!.me.seat))
            .size,
        ).toBe(capacity);
        expect(host.snapshots.get(code)?.scores).toEqual({ A: 0, B: 0 });
        await verifyTeamCards(players, code);
        await screenshotTeam(host, info, 'comienzo');

        await host.page
          .getByRole('button', { name: 'Ir al mazo' })
          .click(teamActionOptions);
        const mazo = host.page.getByRole('dialog', { name: '¿Ir al mazo?' });
        await expect(
          mazo.getByText('Tu equipo entrega esta mano. B suma 1 punto.'),
        ).toBeVisible();
        await host.page.keyboard.press('Escape');
        await expect(mazo).toBeHidden();
        await host.page
          .getByRole('button', { name: 'Reportar un problema' })
          .click(teamActionOptions);
        const report = host.page.getByRole('dialog', {
          name: 'Reportar un problema',
        });
        await expect(
          report.getByRole('button', { name: 'Enviar reporte' }),
        ).toBeDisabled();
        await report
          .getByRole('button', { name: 'Cancelar' })
          .click(teamActionOptions);

        const played = new Set<string>();
        let enlarged = false;
        let keyboard = true;
        for (let turn = 0; turn < 390; turn++) {
          const current = host.snapshots.get(code)!;
          if (current.result) break;
          const actor = players.find(
            (player) => player.snapshots.get(code)?.me.seat === current.actor,
          )!;
          const state = actor.snapshots.get(code)!;
          const hand = state.hand!;
          const pending = hand.pending;
          const allowed = (type: TeamAction['type']) =>
            state.allowed.find((action) => action.type === type);

          if (
            capacity === 6 &&
            current.seq === 1 &&
            pending?.kind === 'truco'
          ) {
            await expect(
              actor.page.getByRole('region', { name: 'Responder canto' }),
            ).toBeVisible();
            await expect(
              actor.page.getByRole('heading', { name: /¡Truco!/ }),
            ).toBeFocused();
            for (const other of players.filter((player) => player !== actor))
              await expect(
                other.page.getByRole('button', {
                  name: '¡Quiero!',
                  exact: true,
                }),
              ).toHaveCount(0);
            await screenshotTeam(actor, info, 'respuesta');

            const cards = state.hand!.myCards;
            await actor.page.close();
            const cut = await view(
              host,
              code,
              (snap) => snap.timers?.grace === true,
            );
            expect(cut.timers?.seat).toBe(state.me.seat);
            await expect(
              host.page.getByText(
                `Esperando que vuelva ${seatLabel(state.me.seat)}.`,
              ),
            ).toBeVisible();
            await screenshotTeam(host, info, 'reconexion');
            actor.page = await actor.context.newPage();
            observeTeamStates(actor);
            await actor.page.goto(`/?mesa=${code}`);
            // Al volver llega un nuevo estado a todos, incluidas las cartas propias.
            const back = await view(
              actor,
              code,
              (snap) =>
                snap.revision > cut.revision && snap.timers?.grace === false,
            );
            expect(back.hand?.myCards).toEqual(cards);
            expect(back.hand?.pending).toEqual(pending);
          }
          if (
            capacity === 6 &&
            !enlarged &&
            hand.tricks.length === 1 &&
            hand.plays.length === 0
          ) {
            enlarged = true;
            await expect(
              host.page
                .getByRole('list', { name: 'Cartas jugadas' })
                .getByRole('listitem'),
            ).toHaveCount(6);
            await screenshotTeam(host, info, 'baza');
            const size = host.page.viewportSize()!;
            await host.page.setViewportSize({ width: 768, height: 1024 });
            await screenshotTeam(host, info, 'baza-intermedia');
            await host.page.setViewportSize(size);
            await expectTeamTextReflow(host.page, 'Mesa de equipos', 6);
            const sizes = await host.page
              .locator('main button:visible')
              .evaluateAll((buttons) =>
                buttons.map((button) => ({
                  width: button.getBoundingClientRect().width,
                  height: button.getBoundingClientRect().height,
                })),
              );
            expect(
              sizes.every(({ width, height }) => width >= 44 && height >= 44),
            ).toBe(true);
          }

          const action = pending
            ? (hand.number === 1 &&
                pending.kind === 'truco' &&
                allowed('envido')) ||
              allowed('quieroRetruco') ||
              allowed('quieroValeCuatro') ||
              allowed('quiero')
            : (!hand.plays.length && !hand.tricks.length && allowed('truco')) ||
              allowed('play');
          if (!action) throw new Error('La mesa dejó de ofrecer controles.');
          await clickTeamAction(
            actor,
            action,
            keyboard && action.type === 'play',
          );
          const [updated] = await Promise.all(
            players.map((player) =>
              view(player, code, (snap) => snap.seq >= current.seq + 1),
            ),
          );
          expect(updated.seq).toBe(current.seq + 1);
          if (action.type === 'play') {
            const nextHand = updated.hand!;
            const playedHand =
              nextHand.number === hand.number ? nextHand : nextHand.previous!;
            const lastPlay =
              playedHand.plays.at(-1) ?? playedHand.tricks.at(-1)?.plays.at(-1);
            expect(
              lastPlay && { seat: lastPlay.seat, card: cardId(lastPlay.card) },
            ).toEqual({ seat: state.me.seat, card: action.card });
            played.add(state.me.seat);
            keyboard = false;
          }
        }

        if (capacity === 6) expect(enlarged).toBe(true);
        expect([...played].sort()).toEqual(tableOrder(capacity));
        const end = host.snapshots.get(code)!;
        expect(end.result?.reason).toBe('puntos');
        expect(end.hand!.number).toBeGreaterThan(2);
        expect(end.scores[end.result!.winner]).toBeGreaterThanOrEqual(30);
        for (const player of players) {
          const result = player.page.getByRole('heading', {
            name: `Ganó el equipo ${end.result!.winner}`,
          });
          await expect(result).toBeVisible();
          await expect(result).toHaveAttribute('aria-live', 'polite');
          await expect(
            player.page.getByText('Partida definida por puntos.', {
              exact: true,
            }),
          ).toBeVisible();
          expect(player.snapshots.get(code)?.scores).toEqual(end.scores);
        }
        await screenshotTeam(host, info, 'fin');

        for (let index = 0; index < capacity - 1; index++)
          await players[index].page
            .getByRole('button', { name: /Pedir revancha/ })
            .click(teamActionOptions);
        await expect(
          host.page.getByRole('button', {
            name: `Pedir revancha · ${capacity - 1}/${capacity}`,
          }),
        ).toBeDisabled();
        expect(new URL(host.page.url()).searchParams.get('mesa')).toBe(code);
        await players
          .at(-1)!
          .page.getByRole('button', { name: /Pedir revancha/ })
          .click(teamActionOptions);
        await expect
          .poll(() => new URL(host.page.url()).searchParams.get('mesa'))
          .not.toBe(code);
        const rematch = new URL(host.page.url()).searchParams.get('mesa')!;
        expect(rematch).toMatch(/^[A-Z0-9]{6}$/);
        await Promise.all(
          players.map(async (player) => {
            const start = await view(
              player,
              rematch,
              (snap) => snap.table.status === 'playing',
            );
            expect(start.me.seat).toBe(player.snapshots.get(code)?.me.seat);
            expect(start.scores).toEqual({ A: 0, B: 0 });
            expect(start.seq).toBe(0);
            expect(new URL(player.page.url()).searchParams.get('mesa')).toBe(
              rematch,
            );
            await expect(
              player.page.getByRole('region', { name: 'Fin de la partida' }),
            ).toHaveCount(0);
            await expect(selects(player.page)).toHaveCount(3);
          }),
        );
        const openingSeat = host.snapshots.get(rematch)!.actor;
        const starter = players.find(
          (player) => player.snapshots.get(rematch)?.me.seat === openingSeat,
        )!;
        const openingPlay = starter.snapshots
          .get(rematch)!
          .allowed.find((action) => action.type === 'play');
        if (!openingPlay) throw new Error('La revancha no habilitó la mano.');
        await clickTeamAction(starter, openingPlay, false);
        await Promise.all(
          players.map((player) =>
            view(
              player,
              rematch,
              (snap) =>
                snap.seq === 1 && snap.hand?.plays[0]?.seat === openingSeat,
            ),
          ),
        );
      } finally {
        await Promise.all(players.map(({ context }) => context.close()));
      }
    });
  }
});
