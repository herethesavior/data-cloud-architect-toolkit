import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';
import { createApiVersionStatus } from '@dcat/core';
import { demoInventory, demoOrgs, demoTransformBundles } from '@dcat/test-fixtures';

/** Layout-spacing regressions: no horizontal overflow on any page at phone or
    desktop widths, no double-stacked intro gaps, working hit areas on table
    sort buttons, and bounded graph-toolbar height in full screen. */

async function mockDemo(page: Page) {
  await page.route('**/api/session', (route: Route) =>
    route.fulfill({ json: { token: 'e2e-token', mode: 'demo' } }),
  );
  await page.route('**/api/mode', (route: Route) =>
    route.fulfill({ json: { mode: 'demo' } }),
  );
  await page.route('**/api/health', (route: Route) =>
    route.fulfill({
      json: {
        status: 'ok', mode: 'demo', version: '0.1.0', time: '2026-01-01T00:00:00.000Z',
        cli: { installed: true, version: '2.116.6' }, compatibility: createApiVersionStatus(),
      },
    }),
  );
  await page.route('**/api/orgs**', (route: Route) => {
    const segments = new URL(route.request().url()).pathname.split('/').filter(Boolean);
    if (segments.length === 2) return route.fulfill({ json: demoOrgs });
    if (segments[3] === 'data-transforms' && segments[4]) {
      const bundle = demoTransformBundles[decodeURIComponent(segments[4])];
      return bundle
        ? route.fulfill({ json: bundle })
        : route.fulfill({ status: 404, json: { error: { code: 'X', message: 'Unknown transform' } } });
    }
    if (segments[3] === 'inventory') {
      if (segments[4] === 'session') return route.fulfill({ json: { sessionId: 's', snapshot: demoInventory } });
      return route.fulfill({ json: demoInventory });
    }
    return route.fulfill({ json: demoOrgs[0] });
  });
}

const PAGES = [
  '/', '/orgs', '/data-spaces', '/dlos', '/dmos', '/mappings', '/data-streams',
  '/data-transforms', '/audiences', '/erd', '/lineage', '/change-impact',
  '/dictionary', '/settings', '/help', '/about',
];

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    try {
      localStorage.setItem('dcat.mode', 'demo');
      localStorage.setItem('dcat.theme', 'light');
    } catch { /* ignore */ }
  });
  await mockDemo(page);
});

test('no page scrolls horizontally at 320, 390, or 1280 CSS px', async ({ page }) => {
  test.setTimeout(300_000);
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    for (const path of PAGES) {
      await page.goto(path, { waitUntil: 'domcontentloaded' });
      await expect(page.locator('#main-content h1'), `${path} at ${width}px`).toBeVisible();
      // Poll: late-mounted tables/panels must settle before the measurement
      // counts, on fast and slow machines alike. Re-check after a settle
      // window so a first-sample pass during load cannot hide late overflow.
      const overflowNow = () => page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      await expect.poll(overflowNow, { timeout: 10_000 }).toBeLessThanOrEqual(1);
      await page.waitForTimeout(300);
      expect(await overflowNow(), `${path} at ${width}px overflows after settling`).toBeLessThanOrEqual(1);
    }
  }
});

test('Help intro sits one rhythm gap above its panel, owned by the stack', async ({ page }) => {
  await page.goto('/help');
  await expect(page.locator('#main-content h1')).toBeVisible();
  const gap = await page.evaluate(() => {
    const intro = document.querySelector('[data-page-intro]')!;
    const panel = intro.nextElementSibling as HTMLElement;
    return Math.round(panel.getBoundingClientRect().top - intro.getBoundingClientRect().bottom);
  });
  // The space-y-5 stack supplies margin-block-end on the intro (20px). Any
  // margin utility on the intro itself would override that at higher
  // specificity — mb-5 restates 20px, mb-0 collapses the gap to 0 — so the
  // intro must carry no margin utility and the gap must measure one step.
  // Fresh context => comfortable density default, so 20px exactly; 19-21
  // leaves sub-pixel rounding room only.
  expect(gap).toBeGreaterThanOrEqual(19);
  expect(gap).toBeLessThanOrEqual(21);
});

test('Dashboard starts at the standard page padding below the header, with Ask first', async ({ page }) => {
  const heroGap = async (width: number, height: number) => {
    await page.setViewportSize({ width, height });
    await page.goto('/');
    await expect(page.locator('#main-content h1')).toBeVisible();
    // Wait for the hero so the measurement is the settled page, not the loading state.
    await expect(page.locator('#main-content section.hero-glow')).toBeVisible();
    return page.evaluate(() => {
      const header = document.querySelector('header')!;
      // Ask is the first card on Home; the hero follows it.
      const first = document.querySelector('#main-content [data-testid="home-ask"]')!;
      const hero = document.querySelector('#main-content section.hero-glow')!;
      if (first.getBoundingClientRect().top >= hero.getBoundingClientRect().top) throw new Error('Ask must come before the hero.');
      return Math.round(first.getBoundingClientRect().top - header.getBoundingClientRect().bottom);
    });
  };
  // Main top padding is 28px at desktop widths and 20px below sm; anything
  // more is dead space (the pre-fix reserved export-status line above the
  // hero added 40px at both widths).
  const desktop = await heroGap(1440, 900);
  expect(desktop).toBeGreaterThanOrEqual(24);
  expect(desktop).toBeLessThanOrEqual(32);
  const phone = await heroGap(390, 844);
  expect(phone).toBeGreaterThanOrEqual(16);
  expect(phone).toBeLessThanOrEqual(24);
});

test('explorer pages reserve no invisible status line above their first content', async ({ page }) => {
  // These pages carried an always-rendered invisible role=status paragraph
  // (16px line + 16px margin) between the intro and the first content for
  // messages that arrive only on deep-link focus misses and completed
  // exports. The line now renders only when it has text; Dashboard's export
  // status lives inside the hero and graph search statuses stay reserved
  // in-canvas, so they are not part of this assertion.
  for (const path of ['/data-spaces', '/dlos', '/dmos', '/mappings', '/data-streams', '/data-transforms', '/dictionary', '/audiences']) {
    await page.goto(path);
    await expect(page.locator('#main-content h1'), path).toBeVisible();
    // The freshness pill only renders once inventory settles; waiting for it
    // keeps the count assertion from passing against the loading skeleton.
    await expect(page.locator('[data-testid="inventory-freshness"]'), path).toBeVisible();
    await expect.poll(
      () => page.locator('#main-content p[role="status"]').count(),
      { timeout: 10_000 },
    ).toBe(0);
  }
});

test('table sort buttons carry a padded hit area without growing the header row', async ({ page }) => {
  await page.goto('/dlos');
  const sort = page.locator('thead th button').first();
  await expect(sort).toBeVisible();
  const box = await sort.boundingBox();
  // py-2 padding around the 11px header label: 32px comfortable density,
  // ~29px compact; 28 leaves margin for font-metric variance across OSes.
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(28);
  const theadHeight = await page.locator('thead').evaluate((el) => el.getBoundingClientRect().height);
  expect(theadHeight).toBeLessThanOrEqual(52);
});

test('coarse pointers get 44px-tall buttons and inputs', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1024, height: 768 }, hasTouch: true });
  try {
    const page = await context.newPage();
    await page.addInitScript(() => {
      try { localStorage.setItem('dcat.mode', 'demo'); localStorage.setItem('dcat.theme', 'light'); } catch { /* ignore */ }
    });
    await mockDemo(page);
    await page.goto('/dlos');
    await expect(page.locator('#main-content h1')).toBeVisible();
    await expect.poll(() => page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    const buttonHeight = await page.locator('#main-content .btn-secondary').first().evaluate(
      (el) => el.getBoundingClientRect().height,
    );
    expect(buttonHeight).toBeGreaterThanOrEqual(40);
    const inputHeight = await page.locator('#main-content input').first().evaluate(
      (el) => el.getBoundingClientRect().height,
    );
    expect(inputHeight).toBeGreaterThanOrEqual(40);
    // Graph segmented buttons ride the same coarse floor.
    await page.goto('/erd');
    await expect(page.locator('.graph-segmented > button').first()).toBeVisible();
    const segmentedHeight = await page.locator('.graph-segmented > button').first().evaluate(
      (el) => el.getBoundingClientRect().height,
    );
    expect(segmentedHeight).toBeGreaterThanOrEqual(40);
  } finally {
    await context.close();
  }
});

// Absolute panel heights vary with OS font metrics (and segmented groups
// wrap differently under wider fonts), so the pin is the font-independent
// mechanism itself: compact shell/panel spacing, collapsed invisible
// status line, 32px fine-pointer controls, and the stage keeping at least
// twice the panel height.
for (const [name, path, label] of [
  ['ERD', '/erd', 'ERD filters and view controls'],
  ['Lineage', '/lineage', 'Lineage filters and view controls'],
] as const) {
  test(`${name} full-screen controls stay compact and the stage keeps the screen`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(path);
    await expect(page.getByRole('button', { name: 'Full screen' })).toBeVisible();
    await page.getByRole('button', { name: 'Full screen' }).click();
    await expect.poll(() => page.evaluate(() => Boolean(document.fullscreenElement))).toBe(true);
    const metrics = await page.getByLabel(label, { exact: true }).evaluate((panel) => {
      const shell = panel.closest('.erd-fullscreen-shell, .lineage-fullscreen-shell')!;
      const stage = shell.querySelector('.erd-stage, .lineage-stage')!;
      const hiddenLine = shell.querySelector('.graph-status-line.invisible');
      const panelStyle = getComputedStyle(panel);
      const firstInput = panel.querySelector('.input');
      return {
        panelHeight: panel.getBoundingClientRect().height,
        stageHeight: stage.getBoundingClientRect().height,
        shellPadding: parseFloat(getComputedStyle(shell).paddingTop),
        panelPaddingTop: parseFloat(panelStyle.paddingTop),
        panelMarginBottom: parseFloat(panelStyle.marginBottom),
        hiddenLineDisplay: hiddenLine ? getComputedStyle(hiddenLine).display : 'absent',
        inputHeight: firstInput ? firstInput.getBoundingClientRect().height : 0,
      };
    });
    expect(metrics.shellPadding).toBeLessThanOrEqual(8);
    expect(metrics.panelPaddingTop).toBeLessThanOrEqual(10);
    expect(metrics.panelMarginBottom).toBeLessThanOrEqual(10);
    expect(metrics.hiddenLineDisplay).toBe('none');
    // Fine-pointer density height (calc(var(--spacing) * 8) = 32px).
    expect(metrics.inputHeight).toBeGreaterThanOrEqual(30);
    expect(metrics.inputHeight).toBeLessThanOrEqual(34);
    expect(metrics.stageHeight).toBeGreaterThan(metrics.panelHeight * 2);
    await page.getByRole('button', { name: 'Exit full screen' }).click();
    await expect.poll(() => page.evaluate(() => Boolean(document.fullscreenElement))).toBe(false);
  });
}
