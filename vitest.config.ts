import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const fromRoot = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@dcat/core': fromRoot('./packages/core/src/index.ts'),
      '@dcat/salesforce-cli': fromRoot('./packages/salesforce-cli/src/index.ts'),
      '@dcat/data360-api': fromRoot('./packages/data360-api/src/index.ts'),
      '@dcat/exporters': fromRoot('./packages/exporters/src/index.ts'),
      '@dcat/test-fixtures': fromRoot('./packages/test-fixtures/src/index.ts'),
    },
  },
  test: {
    globals: true,
    environment: 'node',
    // Each test file starts in its own worker and some import large modules (the AI provider SDKs, the whole tool set).
    // Under a busy CI machine that can pass the 5 s default without anything being wrong.
    testTimeout: 20_000,
    hookTimeout: 30_000,
    include: ['packages/**/*.test.ts', 'apps/**/*.test.ts', 'apps/**/*.test.tsx', 'scripts/**/*.test.ts'],
    setupFiles: ['./vitest.setup.ts'],
    coverage: {
      provider: 'v8',
      include: ['packages/**/src/**/*.ts', 'apps/**/src/**/*.ts'],
    },
  },
});
