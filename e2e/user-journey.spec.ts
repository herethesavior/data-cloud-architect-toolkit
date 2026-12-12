import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';
import { createApiVersionStatus } from '@dcat/core';
import { demoInventory, demoOrgs } from '@dcat/test-fixtures';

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
    const path = new URL(route.request().url()).pathname;
    if (path.split('/').filter(Boolean).length === 2) return route.fulfill({ json: demoOrgs });
    return route.fulfill({ json: { sessionId: 'journey-session', snapshot: demoInventory } });
  });
}

const PAGES = [
  'Dashboard', 'Org Connections', 'Data Spaces', 'DLO Explorer', 'DMO Explorer',
  'Mapping Explorer', 'Data Stream Explorer', 'Data Transform Explorer',
  'Audiences & Profiles', 'ERD Explorer', 'Data Lineage Explorer',
  'Change Impact Analyzer', 'Data Dictionary', 'Settings & Diagnostics', 'Help', 'About DCAT',
];

test('user journey: every page loads, links resolve, palette search works', async ({ page }) => {
  test.setTimeout(120_000);
  page.on('pageerror', (error) => console.log(`[pageerror] ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') console.log(`[console] ${message.text()}`);
  });
  await page.addInitScript(() => {
    try {
      localStorage.setItem('dcat.mode', 'demo');
      localStorage.setItem('dcat.theme', 'light');
    } catch { /* ignore */ }
  });
  await mockDemo(page);
  await page.goto('/');
  await expect(page.getByText('Sample inventory')).toBeVisible();

  for (const name of PAGES) {
    const link = page.locator('#desktop-sidebar').getByRole('link', { name });
    if (name !== 'Dashboard') await link.click();
    await expect(page.locator('h1'), name).toHaveText(name === 'Dashboard' ? /Your Data 360 model/ : name);
    await expect(page.getByRole('alert'), name).toHaveCount(0);
  }

  // Palette search finds deferred families and opens them.
  await page.getByRole('button', { name: 'Search metadata' }).click();
  const palette = page.getByRole('dialog', { name: 'Search metadata' });
  await palette.getByRole('combobox', { name: 'Search inventory metadata' }).fill('Engaged Accounts');
  await expect(palette.getByText('Engaged Accounts')).toBeVisible();
  await palette.getByText('Engaged Accounts').click();
  await expect(page.locator('h1')).toHaveText('Audiences & Profiles');

  // The palette deep link opened the segment drawer; follow its DMO link.
  const drawer = page.getByRole('dialog');
  await expect(drawer).toBeVisible();
  await drawer.getByText('Account_DMO__dlm').click();
  await expect(page.locator('h1')).toHaveText('DMO Explorer');
  await page.keyboard.press('Escape');

  // Lineage: select a segment node, open its record.
  await page.locator('#desktop-sidebar').getByRole('link', { name: 'Data Lineage Explorer' }).click();
  await expect(page.getByText('51 steps', { exact: true })).toBeVisible();
  await page.getByPlaceholder(/Find a step/).fill('Engaged Accounts');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(500);
  await expect(page.getByText(/Engaged Accounts/).first()).toBeVisible();

  // Change impact on a DMO shows audience/action groups.
  await page.goto('/change-impact?target=dmo:Account_DMO__dlm&direction=downstream&depth=all');
  await expect(page.getByRole('heading', { name: 'Audiences to review' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Actions to review' })).toBeVisible();

  // Settings opt-out toggle exists and persists.
  await page.locator('#desktop-sidebar').getByRole('link', { name: 'Settings & Diagnostics' }).click();
  const toggle = page.getByLabel(/Load audience and profile definitions/);
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await page.reload();
  await expect(page.getByLabel(/Load audience and profile definitions/)).not.toBeChecked();
});
