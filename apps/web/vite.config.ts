import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const fromRoot = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const connectorPort = process.env.DCAT_PORT ?? '3847';

export default defineConfig(({ mode }) => {
  // Fold the same VITE_HOSTED signal isHosted() reads into a literal the
  // bundler keeps, so the built bundle itself proves which behaviour it
  // carries (scripts/ensure-local-web.mjs probes it before serving).
  const buildKind = loadEnv(mode, fromRoot('./'), '').VITE_HOSTED === 'true' ? 'hosted' : 'local';
  return {
  define: {
    __DCAT_BUILD_KIND__: JSON.stringify(buildKind),
  },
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
  };
});
