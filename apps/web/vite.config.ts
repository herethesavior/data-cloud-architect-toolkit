import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const fromRoot = (path: string) => fileURLToPath(new URL(path, import.meta.url));
// Mirror the connector's port rule (1024-65535, else 3847): proxying to a
// raw invalid value (e.g. DCAT_PORT=80) pointed the dev UI at a dead port
// while the connector silently listened on 3847.
const parsedPort = Number(process.env.DCAT_PORT ?? '3847');
const connectorPort = Number.isInteger(parsedPort) && parsedPort >= 1024 && parsedPort <= 65535
  ? parsedPort
  : 3847;

export default defineConfig(({ mode }) => ({
  root: fromRoot('./'),
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@dcat/core': fromRoot('../../packages/core/src/index.ts'),
      '@dcat/salesforce-cli': fromRoot('../../packages/salesforce-cli/src/index.ts'),
      '@dcat/data360-api': fromRoot('../../packages/data360-api/src/index.ts'),
      '@dcat/exporters': fromRoot('../../packages/exporters/src/index.ts'),
      '@dcat/test-fixtures': fromRoot('../../packages/test-fixtures/src/index.ts'),
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${connectorPort}`,
        changeOrigin: true,
      },
    },
  },
  build: {
    // Hosted (`dist`) is the Pages/Worker deploy contract. Local builds go to
    // `dist-local` so the two modes can never overwrite each other: the mode
    // is baked into the bundle (`VITE_HOSTED`), and serving the wrong mode's
    // bundle locally was the cause of "hosted-only" UI fixes.
    outDir: mode === 'hosted' ? 'dist' : 'dist-local',
    emptyOutDir: true,
  },
}));
