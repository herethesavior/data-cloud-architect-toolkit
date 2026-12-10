#!/usr/bin/env node
// One-command launcher for the packaged local app. Runs before the bundled
// connector module so the static UI and bundled web assets are wired up first.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(`DCAT local app

  npx -y @dcat-toolkit/dcat@latest

Starts the DCAT workbench at http://127.0.0.1:3847. Leave this terminal open
while you use DCAT and stop it with Ctrl+C.

Options (environment variables):
  DCAT_PORT   Port to listen on (default 3847).
  DCAT_DEMO   Set to true to start in demo mode.

Needs Node.js 22.12 or newer. To connect a real Salesforce org, open the app
and use Org Connections (it checks for Salesforce CLI and walks you through
the browser login). Demo mode needs no org at all.`);
  process.exit(0);
}

if (!process.argv.includes('--serve-static')) process.argv.push('--serve-static');
process.env.DCAT_WEB_DIST ??= join(here, '..', 'web');

// Fail fast on an incomplete install instead of starting a connector that
// serves a "run npm run dev:web" text page to package users.
if (!existsSync(join(process.env.DCAT_WEB_DIST, 'index.html'))) {
  console.error('The DCAT web bundle is missing (web/index.html). Reinstall the package, or from a repository checkout build it with: npm run build:local');
  process.exit(1);
}

// The connector reports this in Settings; keep it in step with the package
// instead of a constant baked into the bundle at build time.
try {
  const pkg = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'));
  if (typeof pkg.version === 'string') process.env.DCAT_VERSION ??= pkg.version;
} catch { /* built-in fallback applies */ }

const entry = join(here, '..', 'dist', 'dcat.mjs');
if (!existsSync(entry)) {
  console.error('The DCAT local bundle is missing (dist/dcat.mjs). From a repository checkout, build it with: npm run build:local');
  process.exit(1);
}

await import(pathToFileURL(entry).href);
