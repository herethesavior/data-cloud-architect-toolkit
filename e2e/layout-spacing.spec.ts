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
      await page.waitForTimeout(150);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow, `${path} at ${width}px overflows by ${overflow}px`).toBeLessThanOrEqual(1);
    }
  }
});

test('Help intro sits one rhythm gap above its panel, not two', async ({ page }) => {
  await page.goto('/help');
  await expect(page.locator('#main-content h1')).toBeVisible();
  const gap = await page.evaluate(() => {
    const intro = document.querySelector('#main-content h1')!.closest('div')!.parentElement!;
    const panel = intro.nextElementSibling as HTMLElement;
    return Math.round(panel.getBoundingClientRect().top - intro.getBoundingClientRect().bottom);
  });
  // space-y-5 rhythm is 20px; the pre-fix double stack measured 40px.
  expect(gap).toBeLessThanOrEqual(24);
});

test('table sort buttons carry a padded hit area', async ({ page }) => {
  await page.goto('/dlos');
  const sort = page.getByRole('button', { name: /Object/ }).first();
  await expect(sort).toBeVisible();
  const box = await sort.boundingBox();
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(30);
});

for (const [name, path, label, maxPanelHeight] of [
  ['ERD', '/erd', 'ERD filters and view controls', 225],
  ['Lineage', '/lineage', 'Lineage filters and view controls', 265],
] as const) {
  test(`${name} full-screen controls stay compact and the stage keeps the screen`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(path);
    await expect(page.getByRole('button', { name: 'Full screen' })).toBeVisible();
    await page.getByRole('button', { name: 'Full screen' }).click();
    await expect.poll(() => page.evaluate(() => Boolean(document.fullscreenElement))).toBe(true);
    const metrics = await page.getByLabel(label, { exact: true }).evaluate((panel) => {
      const shell = panel.parentElement!;
      const stage = shell.querySelector('.erd-stage, .lineage-stage')!;
      return {
        panelHeight: panel.getBoundingClientRect().height,
        stageHeight: stage.getBoundingClientRect().height,
        shellPadding: parseFloat(getComputedStyle(shell).paddingTop),
      };
    });
    expect(metrics.panelHeight, `${name} panel` ).toBeLessThanOrEqual(maxPanelHeight);
    expect(metrics.shellPadding).toBeLessThanOrEqual(8);
    expect(metrics.stageHeight).toBeGreaterThan(metrics.panelHeight * 2.5);
    await page.getByRole('button', { name: 'Exit full screen' }).click();
    await expect.poll(() => page.evaluate(() => Boolean(document.fullscreenElement))).toBe(false);
  });
}
