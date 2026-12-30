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

test('the packaged app works under its content security policy, with no violations', async ({ page }) => {
  const violations: string[] = [];
  page.on('console', (message) => {
    if (/Content Security Policy|violates the following/i.test(message.text())) violations.push(message.text());
  });
  await page.addInitScript(() => {
    (window as unknown as { __cspViolations: string[] }).__cspViolations = [];
    document.addEventListener('securitypolicyviolation', (event) => {
      (window as unknown as { __cspViolations: string[] }).__cspViolations.push(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });

  const response = await page.goto('/settings');
  const policy = response!.headers()['content-security-policy'] ?? '';
  expect(policy).toContain("script-src 'self'");
  expect(policy).not.toMatch(/unsafe-inline|unsafe-eval/);

  // Exercise what runs script: the assistant settings, a skill saved to IndexedDB, and a route change.
  await expect(page.getByTestId('skills-settings')).toBeVisible();
  await page.getByLabel("Or paste the skill's text").fill('---\nname: csp-check\ndescription: Checks things. Use when asked.\n---\n\nBe brief.\n');
  await page.getByRole('button', { name: 'Review pasted skill' }).click();
  await page.getByTestId('skill-review').getByRole('button', { name: 'Add, keep off' }).click();
  await expect(page.getByTestId('skill-csp-check')).toBeVisible();
  await page.goto('/');
  await expect(page.getByTestId('home-ask')).toBeVisible();

  expect(await page.evaluate(() => (window as unknown as { __cspViolations: string[] }).__cspViolations)).toEqual([]);
  expect(violations).toEqual([]);
});
