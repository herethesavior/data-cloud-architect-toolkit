import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { assetPathFromIndex, bundleIsHostedBuild } from './ensure-local-web.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outfile = resolve(root, 'apps/web/dist/_worker.js');

await build({
  entryPoints: [resolve(root, 'apps/hosted-worker/src/pages.ts')],
  outfile,
  bundle: true,
  platform: 'neutral',
  format: 'esm',
  target: 'es2022',
  mainFields: ['module', 'main'],
  minify: true,
  legalComments: 'none',
  logLevel: 'info',
});

// Keep server code out of the public asset manifest for the standalone Worker
// deployment. Pages still consumes _worker.js as the advanced-mode function.
await writeFile(resolve(root, 'apps/web/dist/.assetsignore'), '_worker.js\n');

// Wrong-mode guard (mirror of assessLocalBuild): an ambient VITE_HOSTED=false
// can turn the `--mode hosted` web build into a local-behaviour bundle in
// dist/. CI and deploys must fail loudly instead of shipping that bundle.
const distDir = resolve(root, 'apps/web/dist');
const indexHtml = await readFile(join(distDir, 'index.html'), 'utf8').catch(() => null);
const assetPath = indexHtml ? assetPathFromIndex(indexHtml) : null;
const assetText = assetPath
  ? await readFile(join(distDir, assetPath), 'utf8').catch(() => null)
  : null;
if (!assetText || !bundleIsHostedBuild(assetText)) {
  console.error('Hosted web build is missing, incomplete, or was built with local behaviour (check VITE_HOSTED in the environment). Refusing to package it; rebuild with: npm run build:hosted');
  process.exit(1);
}
