import { expect, test } from '@playwright/test';
import { mockDemoConnector } from './support/demoConnector.ts';

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    try {
      localStorage.setItem('dcat.mode', 'demo');
      localStorage.setItem('dcat.theme', 'light');
    } catch {
      // Defaults apply when storage is unavailable.
    }
  });
  await mockDemoConnector(page);
});

test('a first visit says it is sample data, points to the next step, and stays dismissed', async ({ page }) => {
  await page.goto('/');
  const welcome = page.getByRole('region', { name: 'About the sample data' });
  await expect(welcome).toContainText('You are looking at sample data');
  // Ask is first, then the guided questions, then the overview; the welcome note comes before the questions.
  const askTop = (await page.getByTestId('home-ask').boundingBox())!.y;
  const welcomeTop = (await welcome.boundingBox())!.y;
  const heroTop = (await page.locator('section.hero-glow').boundingBox())!.y;
  expect(askTop).toBeLessThan(welcomeTop);
  expect(welcomeTop).toBeLessThan(heroTop);

  await welcome.getByRole('button', { name: 'Dismiss this message' }).click();
  await expect(welcome).toHaveCount(0);
  await page.reload();
  await expect(page.locator('section.hero-glow')).toBeVisible();
  await expect(page.getByRole('region', { name: 'About the sample data' })).toHaveCount(0);
});

test('the sample-data note opens Org Connections and the tour', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Connect your org' }).click();
  await expect(page.locator('h1')).toHaveText('Org Connections');
  await page.goto('/');
  await page.getByRole('button', { name: 'Take the five-minute tour' }).click();
  await expect(page.locator('h1')).toHaveText('Help');
});

for (const path of ['/lineage', '/erd']) {
  test(`${path}: the toolbar keeps what people reach for in view and the layout options one click away`, async ({ page }) => {
    await page.goto(path);
    const more = page.getByRole('button', { name: 'More options' });
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByLabel('Auto-layout direction')).toBeHidden();
    for (const name of ['Zoom in', 'Zoom out', 'Fit diagram', 'Full screen']) {
      await expect(page.getByRole('button', { name })).toBeVisible();
    }

    await more.click();
    const fewer = page.getByRole('button', { name: 'Fewer options' });
    await expect(fewer).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByLabel('Auto-layout direction')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Auto layout' })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Grid (on|off)$/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Minimap (on|off)$/ })).toBeVisible();

    await fewer.click();
    await expect(page.getByLabel('Auto-layout direction')).toBeHidden();
  });
}
