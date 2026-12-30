import type { Page, Route } from '@playwright/test';
import { createApiVersionStatus } from '@dcat/core';
import type { InventorySnapshot } from '@dcat/core';
import { demoInventory, demoOrgs } from '@dcat/test-fixtures';

/**
 * A small mock connector in demo mode, for specs that only need Home or an explorer to load. It can
 * hold the inventory back (to look at loading states), break it, or serve a different snapshot.
 */

const health = {
  status: 'ok',
  mode: 'demo',
  version: '0.1.0',
  time: '2026-11-18T00:00:00.000Z',
  cli: { installed: true, version: '2.116.6', error: null },
};

export interface DemoConnectorOptions {
  /** The inventory is not answered until this resolves. */
  gate?: Promise<void>;
  inventory?: InventorySnapshot;
  failWith?: string;
}

export async function mockDemoConnector(page: Page, options: DemoConnectorOptions = {}) {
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
