import { spawnSync } from 'node:child_process';
import { chmod, cp, mkdir, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packageDir = resolve(root, 'packages/dcat');
const webDist = resolve(root, 'apps/web/dist-local');

// The packaged app serves the production web build; build it the same way the
// repository `npm start` flow does (default Vite mode into dist-local, never
// the hosted mode's dist).
const viteBin = resolve(root, 'node_modules/vite/bin/vite.js');
const vite = spawnSync(process.execPath, [viteBin, 'build', '--config', resolve(root, 'apps/web/vite.config.ts')], {
  cwd: root,
  stdio: 'inherit',
});
if (vite.status !== 0) process.exit(vite.status ?? 1);

const outfile = resolve(packageDir, 'dist/dcat.mjs');
await mkdir(dirname(outfile), { recursive: true });
await build({
  entryPoints: [resolve(root, 'apps/local-connector/src/index.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  tsconfig: resolve(root, 'tsconfig.json'),
  // Fastify's CJS dependencies call require() inside the ESM bundle; the
  // createRequire shim gives them a working require (esbuild's documented fix).
  banner: {
    js: `#!/usr/bin/env node
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);`,
  },
  logLevel: 'info',
});
await chmod(outfile, 0o755);

// Ship only the browser assets; never the Pages worker bundle or its manifest.
const webOut = resolve(packageDir, 'web');
await rm(webOut, { recursive: true, force: true });
await cp(webDist, webOut, {
  recursive: true,
  filter: (source) => !/(^|[\\/])(_worker\.js|\.assetsignore)$/.test(source),
});
