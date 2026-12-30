import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';
import { createApiVersionStatus } from '@dcat/core';
import type { InventorySnapshot } from '@dcat/core';
import { demoInventory, demoOrgs } from '@dcat/test-fixtures';

/**
 * Ask on Home has to work in every state of the inventory: before anything has arrived, while
 * it loads, when it fails, and when Data 360 is off. These tests hold the inventory back (or
 * break it) and look at what the person sees.
 */

const health = {
  status: 'ok',
  mode: 'demo',
  version: '0.1.0',
  time: '2026-11-18T00:00:00.000Z',
  cli: { installed: true, version: '2.116.6', error: null },
};

interface Options {
  /** The inventory is not answered until this resolves. */
  gate?: Promise<void>;
  inventory?: InventorySnapshot;
  failWith?: string;
}

async function mockConnector(page: Page, options: Options = {}) {
  const compatibility = { ...createApiVersionStatus({ mode: 'latest' }), used: '68.0', latest: '68.0', verifiedAt: '2026-11-18T00:00:00.000Z', probeStatus: 'available' as const };
  await page.route('**/api/session', (route: Route) => route.fulfill({ json: { token: 'e2e-token', mode: 'demo' } }));
  await page.route('**/api/mode', (route: Route) => route.fulfill({ json: { mode: 'demo' } }));
  await page.route('**/api/health', (route: Route) => route.fulfill({ json: { ...health, compatibility } }));
  await page.route('**/api/compatibility', (route: Route) => route.fulfill({ json: compatibility }));
  await page.route('**/api/cli/refresh', (route: Route) => route.fulfill({ json: health.cli }));
  await page.route('**/api/orgs**', async (route: Route) => {
    const segments = new URL(route.request().url()).pathname.split('/').filter(Boolean);
    if (segments.length === 2) return route.fulfill({ json: demoOrgs });
    if (segments[3] === 'inventory') {
      await options.gate;
      if (options.failWith) {
        return route.fulfill({ status: 502, json: { error: { code: 'COMMAND_FAILED', message: options.failWith } } });
      }
      const inventory = options.inventory ?? demoInventory;
      return segments[4] === 'session'
        ? route.fulfill({ json: { sessionId: segments[5] ?? 'e2e-session', snapshot: inventory } })
        : route.fulfill({ json: inventory });
    }
    return route.fulfill({ json: demoOrgs.find((org) => org.alias === decodeURIComponent(segments[2] ?? '')) ?? demoOrgs[0] });
  });
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    try {
      localStorage.setItem('dcat.mode', 'demo');
      localStorage.setItem('dcat.theme', 'light');
    } catch {
      // Defaults apply when storage is unavailable.
    }
  });
});

test('Ask is on screen and usable while the inventory loads, and keeps what was typed when it arrives', async ({ page }) => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await mockConnector(page, { gate });
  await page.goto('/');

  const ask = page.getByTestId('home-ask');
  await expect(ask).toBeVisible();
  // Nothing of the inventory is on screen yet, but the question box is.
  await expect(page.getByText('Your Data 360 model, clearly mapped.')).toHaveCount(0);
  const box = ask.getByLabel('Your question');
  await expect(box).toBeEnabled();
  await expect(box).toHaveAttribute('placeholder', /exact API name/);
  await expect(ask.getByTestId('ask-state-note')).toContainText('Loading the inventory');

  await box.fill('Describe Individual__dlm');
  release();

  // The page fills in around it. The box was never torn down, so the question is still there.
  await expect(page.getByText('Your Data 360 model, clearly mapped.')).toBeVisible();
  await expect(box).toHaveValue('Describe Individual__dlm');
  await expect(ask.getByTestId('ask-state-note')).toHaveCount(0);
  await expect(box).toHaveAttribute('placeholder', /^Ask anything, for example: /);
  // Ask is the first thing on the page.
  const askTop = (await ask.boundingBox())!.y;
  const heroTop = (await page.getByText('Your Data 360 model, clearly mapped.').boundingBox())!.y;
  expect(askTop).toBeLessThan(heroTop);
});

test('a failed load says why in the Ask box instead of leaving a box that cannot work', async ({ page }) => {
  await mockConnector(page, { failWith: 'The Salesforce CLI was not found.' });
  await page.goto('/');

  const ask = page.getByTestId('home-ask');
  await expect(page.getByText("Couldn't load the inventory")).toBeVisible();
  const box = ask.getByLabel('Your question');
  await expect(box).toBeDisabled();
  await expect(box).toHaveAttribute('placeholder', 'The inventory could not be loaded yet');
  await expect(ask.getByTestId('ask-state-note')).toBeVisible();
  await expect(ask.getByRole('button', { name: 'Ask', exact: true })).toBeDisabled();
});

test('an org without Data 360 says there is nothing to ask instead of showing a box', async ({ page }) => {
  const off: InventorySnapshot = {
    ...demoInventory,
    dlos: [], dmos: [], mappings: [], dataStreams: [], dataTransforms: [], calculatedInsights: [], segments: [], progress: undefined,
    capabilities: demoInventory.capabilities.map((capability) => ({
      ...capability,
      status: 'unsupported' as const,
      message: 'FUNCTIONALITY_NOT_ENABLED: Data 360 is not enabled for this user or org.',
    })),
  };
  await mockConnector(page, { inventory: off });
  await page.goto('/');

  const ask = page.getByTestId('home-ask');
  await expect(ask).toContainText('Data 360 is not enabled for this org or user');
  await expect(ask.getByLabel('Your question')).toHaveCount(0);
});

test('the example questions come from this org, not from a fixed example', async ({ page }) => {
  await mockConnector(page);
  await page.goto('/');
  const ask = page.getByTestId('home-ask');
  const examples = ask.getByRole('group', { name: 'Example questions' }).getByRole('button');
  await expect(examples.first()).toBeVisible();
  const names = await examples.allTextContents();
  expect(names.length).toBeGreaterThan(0);
  expect(names.some((name) => /Enrich Order Items|Order Item/.test(name))).toBe(true);
  await expect(ask.getByLabel('Your question')).toHaveAttribute('placeholder', `Ask anything, for example: ${names[0]}`);
});
