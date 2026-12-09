import { defineConfig, devices } from '@playwright/test';

// The shipped local app, not the Vite dev server: build the packaged bundle
// and serve it through the packaged bin on the connector port. This is the
// path `npx @dcat-toolkit/dcat` users actually run, and the one the dev-only
// suites cannot see (stale bundle, wrong-mode bundle, static serving).
const baseURL = 'http://127.0.0.1:3847';

export default defineConfig({
  testDir: './e2e',
  testMatch: ['user-journey-regressions.spec.ts', 'local-static.spec.ts'],
  fullyParallel: !process.env.CI,
  workers: process.env.CI ? 1 : undefined,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: 'list',
  use: {
    baseURL,
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'local-static-chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: {
    command: 'npm run build:local && node packages/dcat/bin/dcat.mjs',
    url: 'http://127.0.0.1:3847/api/health',
    // Never reuse a developer's already-running server: that could silently
    // test a different (stale or hosted-mode) bundle than the packaged one.
    reuseExistingServer: false,
    env: { DCAT_PORT: '3847' },
    timeout: 300_000,
  },
});
