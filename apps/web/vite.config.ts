import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import type { Plugin } from 'vite';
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

/**
 * Load the UI font with the page, so text is set in it from the first paint instead of
 * jumping when it arrives. The file name is hashed at build time, so the preload tag is
 * written here, once the bundle is known. (The dev server needs no preload.)
 */
function preloadUiFont(): Plugin {
  // The preload must point where the page will actually find the file, so it follows the configured
  // `base` (a sub-path or a CDN) instead of assuming the site root.
  let base = '/';
  return {
    name: 'dcat-preload-ui-font',
    configResolved(config) {
      base = config.base.endsWith('/') ? config.base : `${config.base}/`;
    },
    transformIndexHtml: {
      order: 'post',
      handler(_html, context) {
        // No bundle means the dev server, which needs no preload.
        if (!context.bundle) return [];
        const asset = Object.keys(context.bundle).find((name) => /inter-latin-wght-normal-.*\.woff2$/.test(name));
        if (!asset) {
          // Without the preload the font swaps in after first paint and the layout shifts. Say so at build time.
          console.warn('[dcat-preload-ui-font] The Inter font file was not found in the bundle, so it is not preloaded.');
          return [];
        }
        return [{
          tag: 'link',
          injectTo: 'head',
          attrs: { rel: 'preload', as: 'font', type: 'font/woff2', crossorigin: '', href: `${base}${asset}` },
        }];
      },
    },
  };
}

export default defineConfig(({ mode }) => ({
  root: fromRoot('./'),
  plugins: [react(), tailwindcss(), preloadUiFont()],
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
