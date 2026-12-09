import { expect, test } from '@playwright/test';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Unmocked checks against the packaged local app (playwright.local-static):
 * the real connector's health payload, the local-mode bundle identity, and
 * live-mode Settings rendering. The journey spec mocks its API; this spec
 * deliberately does not, so a stale or wrong-mode packaged bundle fails here.
 */
const dcatPackage = JSON.parse(
  fs.readFileSync(path.join(process.cwd(), 'packages/dcat/package.json'), 'utf8'),
) as { version: string };

test.beforeEach(async ({ page }) => {
  page.setDefaultTimeout(15_000);
  await page.addInitScript(() => {
    try {
      localStorage.setItem('dcat.mode', 'live');
      localStorage.setItem('dcat.theme', 'light');
    } catch { /* ignore */ }
  });
});

test('packaged server reports the package version and serves a local-mode bundle', async ({ page }) => {
  const health = await page.request.get('/api/health');
  expect(health.ok()).toBe(true);
  const payload = await health.json() as { version: string };
  expect(payload.version).toBe(dcatPackage.version);

  const index = await (await page.request.get('/')).text();
  const assetPath = /<script[^>]+src="(\/assets\/[^"]+\.js)"/.exec(index)?.[1];
  expect(assetPath, 'entry asset in packaged index.html').toBeTruthy();
  const asset = await (await page.request.get(assetPath!)).text();
  // The buster sentinel proves production mode with local behaviour baked in.
  expect(asset).toMatch(/production-v\d+-local/);
  expect(asset).not.toMatch(/-v\d+-hosted/);
});

test('live Settings renders connector diagnostics from the packaged connector', async ({ page }) => {
  await page.goto('/settings');
  await expect(page.getByRole('heading', { name: 'Connection and API compatibility' })).toBeVisible();
  await expect(page.getByText('Connection status')).toBeVisible();
  await expect(page.getByText(dcatPackage.version)).toBeVisible();
});
