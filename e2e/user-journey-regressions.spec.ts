import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';
import { createApiVersionStatus } from '@dcat/core';
import { demoInventory, demoOrgs } from '@dcat/test-fixtures';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Regression coverage for the sitewide user-journey review: each test pins a
 * journey that previously misled the user (stale deep-link replay, broken
 * Back after the skip link, exports ignoring filters, clipped navigation).
 */
async function mockDemo(page: Page, orgs: unknown = demoOrgs) {
  await page.route('**/api/session', (route: Route) =>
    route.fulfill({ json: { token: 'e2e-token', mode: 'demo' } }));
  await page.route('**/api/mode', (route: Route) =>
    route.fulfill({ json: { mode: 'demo' } }));
  await page.route('**/api/health', (route: Route) =>
    route.fulfill({
      json: {
        status: 'ok', mode: 'demo', version: '0.1.0', time: '2026-01-01T00:00:00.000Z',
        cli: { installed: true, version: '2.116.6' }, compatibility: createApiVersionStatus(),
      },
    }));
  await page.route('**/api/orgs**', (route: Route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/orgs')) return route.fulfill({ json: orgs });
    return route.fulfill({ json: { sessionId: 'regression-session', snapshot: demoInventory } });
  });
}

test.beforeEach(async ({ page }) => {
  page.setDefaultTimeout(15_000);
  await page.addInitScript(() => {
    try {
      localStorage.setItem('dcat.mode', 'demo');
      localStorage.setItem('dcat.theme', 'light');
    } catch { /* ignore */ }
  });
});

test('deep-link focus does not replay after picking another item and reloading', async ({ page }) => {
  await mockDemo(page);
  await page.goto('/dlos?focus=dlo%3AAccount_DLO__dll');
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByRole('dialog')).toContainText('Account_DLO__dll');
  await page.keyboard.press('Escape');

  // Open a different DLO by hand, close it, then reload: the URL must no
  // longer name the first DLO, so reload cannot resurrect its drawer.
  await page.getByRole('button', { name: 'Details' }).nth(1).click();
  await page.keyboard.press('Escape');
  await page.reload();
  await expect(page.locator('h1')).toHaveText('DLO Explorer');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(page.url()).not.toContain('focus=');
});

test('Back after the skip link returns to the page named in the address bar', async ({ page }) => {
  await mockDemo(page);
  await page.goto('/dlos');
  await expect(page.locator('h1')).toHaveText('DLO Explorer');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#main-content$/);
  await page.locator('#desktop-sidebar').getByRole('link', { name: 'Mapping Explorer' }).click();
  await expect(page.locator('h1')).toHaveText('Mapping Explorer');
  await page.goBack();
  await expect(page).toHaveURL(/\/dlos(#main-content)?$/);
  await expect(page.locator('h1')).toHaveText('DLO Explorer');
});

test('navigating to another page resets scroll to the top', async ({ page }) => {
  await mockDemo(page);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/help');
  await expect(page.locator('h1')).toHaveText('Help');
  await page.evaluate(() => window.scrollTo(0, 1200));
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(400);
  await page.locator('#desktop-sidebar').getByRole('link', { name: 'About DCAT' }).click();
  await expect(page.locator('h1')).toHaveText('About DCAT');
  await expect.poll(() => page.evaluate(() => window.scrollY), { timeout: 10_000 }).toBeLessThan(50);
});

test('dictionary CSV exports the visible fields, not the whole inventory', async ({ page }) => {
  await mockDemo(page);
  await page.goto('/dictionary');
  await page.getByLabel('Search data dictionary').fill('email');
  await expect(page.getByText(/fields$/).first()).toBeVisible();
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export' }).click();
  await page.getByRole('menuitem', { name: /CSV/ }).click();
  const download = await downloadPromise;
  const file = path.join(os.tmpdir(), `dcat-dictionary-${Date.now()}.csv`);
  await download.saveAs(file);
  const contents = fs.readFileSync(file, 'utf8');
  const lines = contents.trim().split('\n');
  // Every exported row is a field row (DLO/DMO), matching the filtered table;
  // definition placeholder rows from the full-inventory export are gone.
  for (const line of lines.slice(1)) {
    expect(line.startsWith('DLO,') || line.startsWith('DMO,')).toBeTruthy();
  }
  expect(lines.length).toBeLessThan(40);
  fs.unlinkSync(file);
});

test('palette data-space result lands on its Data Spaces card', async ({ page }) => {
  await mockDemo(page);
  await page.goto('/');
  await expect(page.locator('h1')).toHaveText('Dashboard');
  await page.keyboard.press('Control+k');
  const palette = page.getByRole('dialog', { name: 'Search metadata' });
  await expect(palette).toBeVisible();
  await palette.getByRole('combobox', { name: 'Search inventory metadata' }).fill('sales_space');
  const spaceOption = palette.getByRole('option', { name: /Sales Space/ });
  await expect(spaceOption).toBeVisible();
  await spaceOption.click();
  await expect(page.locator('h1')).toHaveText('Data Spaces');
  await expect(page.getByLabel('Search data spaces')).toHaveValue('sales_space');
  await expect(page.locator('main').getByText('sales_space').first()).toBeVisible();
});

test('command palette does not open under an open export menu', async ({ page }) => {
  await mockDemo(page);
  await page.goto('/dlos');
  await expect(page.getByRole('button', { name: 'Details' }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Export' }).click();
  await expect(page.getByRole('menu', { name: 'Export' })).toBeVisible();

  await page.keyboard.press('Control+k');
  expect(await page.getByRole('dialog', { name: 'Search metadata' }).count()).toBe(0);
  await expect(page.getByRole('menu', { name: 'Export' })).toBeVisible();
});

test('ERD filter toolbars stay within phone-width viewports', async ({ page }) => {
  await mockDemo(page);
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/erd');
    await expect(page.locator('.react-flow__node-erdObject').first()).toBeVisible();
    const overflow = await page.evaluate(() => {
      const button = Array.from(document.querySelectorAll('button'))
        .find((entry) => entry.textContent?.includes('All cardinalities'));
      const group = button?.parentElement?.getBoundingClientRect();
      return {
        groupRight: group?.right ?? 0,
        innerWidth: window.innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
      };
    });
    expect(overflow.groupRight, `cardinality group at ${width}px`).toBeLessThanOrEqual(overflow.innerWidth + 1);
    expect(overflow.scrollWidth, `page scrollWidth at ${width}px`).toBeLessThanOrEqual(overflow.innerWidth + 1);
  }
});

test('a focus link on the wrong path redirects to the owning explorer', async ({ page }) => {
  await mockDemo(page);
  await page.goto('/dlos?focus=dmo%3AAccount_DMO__dlm');
  await expect(page).toHaveURL(/\/dmos/);
  await expect(page.locator('h1')).toHaveText('DMO Explorer');
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByRole('dialog')).toContainText('Account_DMO__dlm');
});

test('switching orgs in the header picker lands on the Dashboard', async ({ page }) => {
  const secondOrg = { ...demoOrgs[0], alias: 'second-org', orgId: '00DSECOND000000AAA' };
  await mockDemo(page, [demoOrgs[0], secondOrg]);
  await page.goto('/dlos');
  await expect(page.locator('h1')).toHaveText('DLO Explorer');
  await page.getByLabel('Selected organization').selectOption('second-org');
  await expect(page).toHaveURL(/\/$/);
  await expect(page.locator('h1')).toHaveText('Dashboard');
});

test('stream target facts and data-space pagination keep clear separation', async ({ page }) => {
  await mockDemo(page);
  await page.goto('/data-streams');
  // Table cell: the Known-inventory badge gets its own line under the API
  // name instead of sitting inline against it.
  const cellBadge = page.getByText('Known in inventory', { exact: true }).first();
  const cellApiName = page.getByRole('link', { name: 'Account_DLO__dll' }).first();
  await expect(cellBadge).toBeVisible();
  await expect(cellApiName).toBeVisible();
  const cellBoxes = await page.evaluate(() => {
    const badge = Array.from(document.querySelectorAll('span')).find((el) => el.textContent?.trim() === 'Known in inventory');
    const link = Array.from(document.querySelectorAll('a')).find((el) => el.textContent?.trim() === 'Account_DLO__dll');
    const b = badge?.getBoundingClientRect();
    const a = link?.getBoundingClientRect();
    return b && a ? { badgeTop: b.top, apiNameBottom: a.bottom } : null;
  });
  expect(cellBoxes).not.toBeNull();
  expect(cellBoxes!.badgeTop).toBeGreaterThanOrEqual(cellBoxes!.apiNameBottom - 1);
  // Drawer fact grid: the value of one pair must not crowd the next label.
  await page.getByRole('button', { name: 'Details' }).first().click();
  await page.getByRole('tab', { name: 'Target DLO' }).click();
  const factGap = await page.getByRole('dialog').locator('dl').evaluate((dl) => {
    const style = getComputedStyle(dl);
    return { columnGap: parseFloat(style.columnGap), rowGap: parseFloat(style.rowGap) };
  });
  expect(factGap.columnGap).toBeGreaterThanOrEqual(20);
  expect(factGap.rowGap).toBeGreaterThanOrEqual(6);
  // Drawer header: the badge stands on its own line above the target name,
  // never crowding the API name on the same row.
  const drawerBoxes = await page.getByRole('dialog').evaluate((dialog) => {
    const badge = Array.from(dialog.querySelectorAll('*')).find((el) => el.textContent?.trim() === 'Known in inventory');
    const apiName = Array.from(dialog.querySelectorAll('p')).find((el) => el.textContent?.trim() === 'Account_DLO__dll');
    const b = badge?.getBoundingClientRect();
    const a = apiName?.getBoundingClientRect();
    return b && a ? { badgeBottom: b.bottom, apiNameTop: a.top } : null;
  });
  expect(drawerBoxes).not.toBeNull();
  expect(drawerBoxes!.badgeBottom).toBeLessThanOrEqual(drawerBoxes!.apiNameTop);
  await page.keyboard.press('Escape');

  // Card pagination sits in its own separated footer instead of hugging the chips.
  await page.goto('/data-spaces');
  await expect(page.getByText('Page 1 of 2', { exact: true })).toBeVisible();
  const separation = await page.evaluate(() => {
    const label = Array.from(document.querySelectorAll('span')).find((span) => span.textContent?.trim() === 'Page 1 of 2');
    let element: HTMLElement | null = label?.parentElement ?? null;
    while (element && getComputedStyle(element).borderBottomWidth === '0px') element = element.parentElement;
    if (!element) return { marginTop: 0, borderBottomWidth: 0 };
    const style = getComputedStyle(element);
    return { marginTop: parseFloat(style.marginTop), borderBottomWidth: parseFloat(style.borderBottomWidth) };
  });
  expect(separation.marginTop).toBeGreaterThanOrEqual(12);
  expect(separation.borderBottomWidth).toBeGreaterThanOrEqual(1);
});

test('sidebar destinations are reachable without a sliced group at 900px height', async ({ page }) => {
  await mockDemo(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/dashboard');
  await expect(page.locator('h1')).toHaveText('Dashboard');
  await expect.poll(async () => page.evaluate(() => {
    const container = document.querySelector('#desktop-sidebar .overflow-y-auto');
    const settings = Array.from(document.querySelectorAll('#desktop-sidebar a'))
      .find((link) => link.textContent?.includes('Settings'));
    if (!container || !settings) return false;
    const containerRect = container.getBoundingClientRect();
    const settingsRect = settings.getBoundingClientRect();
    return settingsRect.bottom <= containerRect.bottom + 1 && settingsRect.top >= containerRect.top;
  }), { timeout: 10_000 }).toBe(true);
});
