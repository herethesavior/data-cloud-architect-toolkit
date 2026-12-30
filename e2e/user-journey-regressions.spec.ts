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

test('one Data Space choice carries across explorers and survives reload', async ({ page }) => {
  await mockDemo(page);
  await page.goto('/dlos');
  await expect(page.locator('h1')).toHaveText('DLO Explorer');
  await expect(page.getByLabel('Filter by data space')).toHaveValue('all');
  await page.getByLabel('Filter by data space').selectOption('sales_space');
  // Only sales_space DLOs remain: the default-space Account DLO is gone.
  // (Scoped to the desktop table: the hidden mobile cards duplicate names.)
  await expect(page.locator('main').getByText('Account_DLO__dll')).toHaveCount(0);
  await expect(page.getByRole('table').getByText('Order_DLO__dll')).toBeVisible();

  // The same choice, untouched, filters pages that never had the control.
  await page.locator('#desktop-sidebar').getByRole('link', { name: 'Mapping Explorer' }).click();
  await expect(page.locator('h1')).toHaveText('Mapping Explorer');
  await expect(page.getByLabel('Filter by data space')).toHaveValue('sales_space');
  // Only mappings whose target DMO (or source DLO) is in sales_space remain.
  const dmoSpace = new Map(demoInventory.dmos.map((dmo) => [dmo.apiName.toLowerCase(), dmo.dataSpace]));
  const dloSpace = new Map(demoInventory.dlos.map((dlo) => [dlo.apiName.toLowerCase(), dlo.dataSpace]));
  const spaceOf = (mapping: (typeof demoInventory.mappings)[number]) =>
    dmoSpace.get(mapping.targetObject.toLowerCase()) ?? dloSpace.get(mapping.sourceObject.toLowerCase()) ?? null;
  const salesMappings = demoInventory.mappings.filter((mapping) => spaceOf(mapping) === 'sales_space');
  const defaultMapping = demoInventory.mappings.find((mapping) => spaceOf(mapping) === 'default')!;
  await expect(page.getByText(`${salesMappings.length} of ${demoInventory.mappings.length} mappings`)).toBeVisible();
  await expect(page.locator('main').getByText(defaultMapping.apiName!)).toHaveCount(0);

  await page.locator('#desktop-sidebar').getByRole('link', { name: 'Data Dictionary' }).click();
  await expect(page.locator('h1')).toHaveText('Data Dictionary');
  await expect(page.getByLabel('Filter by data space')).toHaveValue('sales_space');
  await expect(page.locator('main').getByText('Account_DLO__dll')).toHaveCount(0);

  // Persisted for this workspace: a reload keeps it, All data spaces clears it.
  await page.reload();
  await expect(page.locator('h1')).toHaveText('Data Dictionary');
  await expect(page.getByLabel('Filter by data space')).toHaveValue('sales_space');
  await page.getByLabel('Filter by data space').selectOption('all');
  await expect(page.getByRole('table').getByText('Account_DLO__dll').first()).toBeVisible();
});

test('data space cards keep one height and chip paging does not shift the grid', async ({ page }) => {
  // Nine spaces with deliberately uneven linked-object counts, one long
  // label, and one long description: every card must render the same
  // height, and paging one card's linked-object chips must not move any
  // other card or change the document height.
  const counts = [12, 3, 7, 0, 9, 1, 5, 2, 11];
  const inventory = structuredClone(demoInventory);
  inventory.dataSpaces = counts.map((_, index) => ({
    ...demoInventory.dataSpaces[0]!,
    id: `space-${index}`,
    apiName: `space_${index}`,
    label: index === 4 ? 'A considerably longer data space label for the finance domain' : `Space ${index}`,
    description: index === 4
      ? 'A very long description that keeps going well past two lines so the card header grows taller than its neighbours.'
      : `Description for space ${index} with a normal amount of text.`,
    isDefault: index === 0,
  }));
  inventory.dlos = counts.flatMap((count, space) =>
    Array.from({ length: count }, (_, j) => ({
      ...structuredClone(demoInventory.dlos[0]!),
      apiName: `Space${space}_DLO_${j}__dll`,
      label: `Space ${space} DLO ${j} with a fairly long label`,
      dataSpace: `space_${space}`,
    })));
  inventory.dmos = counts.flatMap((count, space) =>
    Array.from({ length: Math.ceil(count / 2) }, (_, j) => ({
      ...structuredClone(demoInventory.dmos[0]!),
      apiName: `Space${space}_DMO_${j}__dlm`,
      label: `Space ${space} DMO ${j}`,
      dataSpace: `space_${space}`,
    })));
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
    if (url.pathname.endsWith('/orgs')) return route.fulfill({ json: demoOrgs });
    return route.fulfill({ json: { sessionId: 'spaces-session', snapshot: inventory } });
  });

  const geometry = () => page.evaluate(() => {
    const cards = [...document.querySelectorAll('main section.panel')];
    const base = cards[0]!.getBoundingClientRect().top;
    return {
      heights: cards.map((card) => Math.round(card.getBoundingClientRect().height)),
      relTops: cards.map((card) => Math.round(card.getBoundingClientRect().top - base)),
      docHeight: document.documentElement.scrollHeight,
    };
  });

  await page.setViewportSize({ width: 1440, height: 1100 });
  await page.goto('/data-spaces');
  await expect(page.locator('main section.panel')).toHaveCount(9);
  // Measure with the page font in place, or a late font swap reads as a layout shift.
  // Resolve to nothing (the FontFaceSet itself cannot be sent back to the test), then prove the face really loaded.
  await page.evaluate(async () => { await document.fonts.ready; });
  expect(await page.evaluate(() => document.fonts.check('14px "Inter Variable"'))).toBe(true);
  const before = await geometry();
  expect(Math.max(...before.heights) - Math.min(...before.heights)).toBeLessThanOrEqual(2);

  const firstCard = page.locator('main section.panel').first();
  await firstCard.getByRole('button', { name: 'Next page' }).click();
  await firstCard.getByRole('button', { name: 'Next page' }).click();
  await page.waitForTimeout(300);
  const after = await geometry();
  expect(Math.max(...after.heights) - Math.min(...after.heights)).toBeLessThanOrEqual(2);
  expect(after.relTops).toEqual(before.relTops);
  expect(after.docHeight).toBe(before.docHeight);

  // The same uniform height holds stacked at phone width.
  await page.setViewportSize({ width: 390, height: 900 });
  await page.waitForTimeout(300);
  const mobile = await geometry();
  expect(Math.max(...mobile.heights) - Math.min(...mobile.heights)).toBeLessThanOrEqual(2);
});

test('change impact inherits the shared Data Space choice', async ({ page }) => {
  await mockDemo(page);
  await page.goto('/dlos');
  await expect(page.locator('h1')).toHaveText('DLO Explorer');
  await page.getByLabel('Filter by data space').selectOption('sales_space');
  await page.locator('#desktop-sidebar').getByRole('link', { name: 'Change Impact Analyzer' }).click();
  await expect(page.locator('h1')).toHaveText('Change Impact Analyzer');
  await page.locator('[aria-label="Impact targets"] button').first().click();
  await expect(page.getByLabel('Data Space')).toHaveValue('sales_space');
  expect(page.url()).toContain('space=sales_space');
});

test('palette data-space result lands on its Data Spaces card', async ({ page }) => {
  await mockDemo(page);
  await page.goto('/');
  await expect(page.locator('h1')).toHaveText(/Your Data 360 model/);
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
  await expect(page.locator('h1')).toHaveText(/Your Data 360 model/);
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

test('anchored About chapter lands below the sticky header at phone width', async ({ page }) => {
  await mockDemo(page);
  await page.setViewportSize({ width: 375, height: 667 });
  await page.goto('/about');
  await expect(page.locator('h1')).toHaveText('About DCAT');
  await page.locator('.chapter-index-link').nth(3).click();
  // Let the smooth scroll settle before measuring; asserting mid-scroll
  // would pass trivially while the heading is still below the fold.
  await page.waitForTimeout(2000);
  const geometry = await page.evaluate(() => {
    const header = document.querySelector('.app-header');
    const target = document.getElementById('story-scroll-flow');
    if (!header || !target) return null;
    const heading = target.querySelector('h2, h3');
    return {
      headerBottom: header.getBoundingClientRect().bottom,
      headingTop: (heading ?? target).getBoundingClientRect().top,
      targetTop: target.getBoundingClientRect().top,
    };
  });
  expect(geometry).not.toBeNull();
  expect(geometry!.headingTop).toBeGreaterThanOrEqual(geometry!.headerBottom - 1);
});

test('command palette reports loading during the first inventory load', async ({ page }) => {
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
  await page.route('**/api/orgs**', async (route: Route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/orgs')) return route.fulfill({ json: demoOrgs });
    // Hold the inventory for ~8s so the palette opens during first load
    // even when parallel workers slow the page boot.
    await new Promise((resolve) => setTimeout(resolve, 8000));
    return route.fulfill({ json: { sessionId: 'regression-session', snapshot: demoInventory } });
  });
  await page.goto('/dlos');
  // Ctrl+K toggles, so only press it when the palette is not open yet; retry
  // until the palette is up so slow parallel boots cannot race the mount.
  await expect.poll(async () => {
    const dialog = page.getByRole('dialog');
    if (await dialog.isVisible().catch(() => false)) {
      return page.getByText('Loading inventory…').isVisible().catch(() => false);
    }
    await page.keyboard.press('Control+K');
    return false;
  }, { timeout: 12_000 }).toBe(true);
  await page.keyboard.press('Escape');
});

test('keyboard navigation moves focus to the page main region', async ({ page }) => {
  await mockDemo(page);
  await page.goto('/dashboard');
  await expect(page.locator('h1')).toHaveText(/Your Data 360 model/);
  const link = page.locator('#desktop-sidebar').getByRole('link', { name: 'Data Spaces' });
  await link.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('h1')).toHaveText('Data Spaces');
  await expect.poll(() => page.evaluate(() => document.activeElement?.id ?? '')).toBe('main-content');
});

test('erase confirmation stays on screen at short viewport heights', async ({ page }) => {
  await mockDemo(page);
  await page.setViewportSize({ width: 667, height: 375 });
  await page.goto('/settings');
  await expect(page.getByRole('heading', { name: 'Stored data' })).toBeVisible();
  await page.getByRole('button', { name: 'Erase all local data' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  const confirmBox = await dialog.getByRole('button', { name: 'Erase all local data' }).boundingBox();
  expect(confirmBox).not.toBeNull();
  expect(confirmBox!.y).toBeGreaterThanOrEqual(0);
  expect(confirmBox!.y + confirmBox!.height).toBeLessThanOrEqual(375);
});

test('a slow first org fetch does not overwrite the saved org selection', async ({ page }) => {
  const firstOrg = { ...demoOrgs[0]!, alias: 'first-org' };
  const secondOrg = { ...demoOrgs[0]!, alias: 'second-org' };
  await page.addInitScript(() => {
    try {
      localStorage.setItem('dcat.selectedOrg', 'second-org');
    } catch { /* ignore */ }
  });
  await mockDemo(page, [firstOrg, secondOrg]);
  // Hold the first org-list response so the app boots with the query unsettled.
  await page.route('**/api/orgs', async (route: Route) => {
    await new Promise((resolve) => setTimeout(resolve, 800));
    await route.fulfill({ json: [firstOrg, secondOrg] });
  });

  await page.goto('/dashboard');
  await expect.poll(() => page.evaluate(() => localStorage.getItem('dcat.selectedOrg'))).toBe('second-org');
  await expect(page.getByLabel('Selected organization')).toHaveValue('second-org');
});

test('dictionary fields and impact actions fit a phone viewport without horizontal scrolling', async ({ page }) => {
  await mockDemo(page);
  await page.setViewportSize({ width: 375, height: 844 });
  await page.goto('/dictionary');

  // Phone layout is cards, not the 680px-minimum table: the table must be
  // hidden and the first card's Analyze impact action reachable in-viewport
  // without any horizontal scrolling.
  await expect(page.getByRole('table', { name: 'Data dictionary fields' })).toBeHidden();
  const impact = page.getByRole('link', { name: 'Analyze impact' }).first();
  await expect(impact).toBeVisible();
  const box = await impact.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(376);
  // A bare text link is a 16px-tall tap target; the card link keeps a
  // finger-sized hit area without growing the desktop table row.
  expect(box!.height).toBeGreaterThanOrEqual(28);
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth + 1);

  // The phone sort control drives the same state as the desktop headers:
  // sorting by Field reorders the cards alphabetically by field API name.
  await page.getByLabel('Sort by').selectOption('field');
  const fieldOrder = await page.evaluate(() => {
    const cards = Array.from(document.querySelectorAll('.panel'))
      .filter((el) => el.getBoundingClientRect().width > 0 && el.textContent?.includes('Analyze impact'));
    return cards.slice(0, 5).map((card) => card.querySelector('dl dd .mono')?.textContent?.trim() ?? '');
  });
  expect(fieldOrder).toEqual([...fieldOrder].sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })));
});

test('audiences segments open from phone cards without horizontal scrolling', async ({ page }) => {
  await mockDemo(page);
  await page.setViewportSize({ width: 375, height: 844 });
  await page.goto('/audiences');

  await expect(page.getByRole('table', { name: 'Segments results' })).toBeHidden();
  const cardTitle = page.locator('button').filter({ hasText: 'Engaged Accounts' }).first();
  await expect(cardTitle).toBeVisible();
  const box = await cardTitle.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x + box!.width).toBeLessThanOrEqual(376);
  await cardTitle.click();
  await expect(page.getByRole('dialog')).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});

test('org connections actions fit a phone viewport without horizontal scrolling', async ({ page }) => {
  await mockDemo(page);
  await page.setViewportSize({ width: 375, height: 844 });
  await page.goto('/orgs');

  await expect(page.getByRole('table', { name: 'Authenticated Salesforce orgs' })).toBeHidden();
  const hide = page.getByRole('button', { name: /^Hide / }).first();
  await expect(hide).toBeVisible();
  const box = await hide.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(376);
  expect(box!.height).toBeGreaterThanOrEqual(32);
});

test('Change Impact filter params do not leak onto other pages', async ({ page }) => {
  await mockDemo(page);
  await page.goto('/change-impact?target=dlo%3AAccount_DLO__dll&conf=source&groups=mappings&q=Legacy&space=default');
  await expect(page.locator('h1')).toHaveText('Change Impact Analyzer');

  await page.locator('#desktop-sidebar').getByRole('link', { name: 'Dashboard' }).click();
  await expect(page).toHaveURL(/\/$/);
  expect(new URL(page.url()).search).toBe('');

  // Returning via the sidebar starts from defaults, not resurrected filters.
  await page.locator('#desktop-sidebar').getByRole('link', { name: 'Change Impact Analyzer' }).click();
  await expect(page.locator('h1')).toHaveText('Change Impact Analyzer');
  expect(new URL(page.url()).search).not.toContain('conf=');
  expect(new URL(page.url()).search).not.toContain('q=');
});

test('Back navigation moves focus to the new page main region', async ({ page }) => {
  await mockDemo(page);
  await page.goto('/dashboard');
  await expect(page.locator('h1')).toHaveText(/Your Data 360 model/);
  await page.locator('#desktop-sidebar').getByRole('link', { name: 'DLO Explorer' }).click();
  await expect(page.locator('h1')).toHaveText('DLO Explorer');

  await page.getByRole('button', { name: 'Details' }).first().focus();
  await page.goBack();
  await expect(page.locator('h1')).toHaveText(/Your Data 360 model/);
  await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toBe('main-content');
});

test('sidebar destinations are reachable without a sliced group at 900px height', async ({ page }) => {
  await mockDemo(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/dashboard');
  await expect(page.locator('h1')).toHaveText(/Your Data 360 model/);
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
