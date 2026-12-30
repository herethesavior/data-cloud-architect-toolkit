import { expect, test } from '@playwright/test';
import { mockDemoConnector } from './support/demoConnector.ts';

/**
 * The desktop menu: every label stays on one line when it is the selected one (it turns bold and gets a marker),
 * whatever the interface density and text size, and its scrollbar is the slim one.
 */

const densities = ['comfortable', 'compact'] as const;
const fontSizes = ['small', 'medium', 'large'] as const;

for (const density of densities) {
  for (const fontSize of fontSizes) {
    test(`the selected "Data Transform Explorer" stays on one line (${density} density, ${fontSize} text)`, async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.addInitScript(([chosenDensity, chosenSize]) => {
        try {
          localStorage.setItem('dcat.mode', 'demo');
          localStorage.setItem('dcat.theme', 'light');
          localStorage.setItem('dcat.density', chosenDensity!);
          localStorage.setItem('dcat.fontSize', chosenSize!);
        } catch {
          // Defaults apply when storage is unavailable.
        }
      }, [density, fontSize]);
      await mockDemoConnector(page);
      await page.goto('/data-transforms');

      const sidebar = page.locator('#desktop-sidebar');
      const item = sidebar.getByRole('link', { name: 'Data Transform Explorer' });
      await expect(item).toHaveAttribute('aria-current', 'page');

      // One line: the label is no taller than one line of its own text, and nothing is cut off.
      const label = item.locator('.sidebar-label');
      const measure = await label.evaluate((node) => {
        const style = getComputedStyle(node);
        return {
          height: node.getBoundingClientRect().height,
          lineHeight: Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize) * 1.5,
          clipped: node.scrollWidth > node.clientWidth + 1,
        };
      });
      expect(measure.height).toBeLessThanOrEqual(measure.lineHeight * 1.2);
      expect(measure.clipped).toBe(false);

      // The marker sits inside the row and does not overlap the text.
      const box = await item.boundingBox();
      const dot = await item.locator('.sidebar-active-dot').boundingBox();
      const text = await label.evaluate((node) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        const rect = range.getBoundingClientRect();
        return { right: rect.right };
      });
      expect(dot!.x + dot!.width).toBeLessThanOrEqual(box!.x + box!.width);
      expect(text.right).toBeLessThanOrEqual(dot!.x);
    });
  }
}

test('every menu label fits on one line, and the menu scrolls with a slim scrollbar', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 700 });
  await page.addInitScript(() => {
    try {
      localStorage.setItem('dcat.mode', 'demo');
      localStorage.setItem('dcat.density', 'comfortable');
      localStorage.setItem('dcat.fontSize', 'large');
    } catch {
      // Defaults apply when storage is unavailable.
    }
  });
  await mockDemoConnector(page);
  await page.goto('/');

  const labels = page.locator('#desktop-sidebar .nav-item .sidebar-label');
  const count = await labels.count();
  expect(count).toBeGreaterThan(10);
  for (let index = 0; index < count; index += 1) {
    const tall = await labels.nth(index).evaluate((node) => node.getBoundingClientRect().height > Number.parseFloat(getComputedStyle(node).lineHeight) * 1.2);
    expect(tall, await labels.nth(index).innerText()).toBe(false);
  }

  const scroller = page.locator('#desktop-sidebar .scroll-slim').first();
  await expect(scroller).toBeVisible();
  // A short window makes the menu scroll: the bar is the slim one (8px with room around the thumb), not the system's.
  const slim = await scroller.evaluate((node) => ({
    scrolls: node.scrollHeight > node.clientHeight,
    width: getComputedStyle(node, '::-webkit-scrollbar').width,
    contained: getComputedStyle(node).overscrollBehaviorY,
  }));
  expect(slim.scrolls).toBe(true);
  expect(slim.width).toBe('8px');
  expect(slim.contained).toBe('contain');
});
