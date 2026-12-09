#!/usr/bin/env node
// One-command launcher for the packaged local app. Runs before the bundled
// connector module so the static UI and bundled web assets are wired up first.
import { existsSync } from 'node:fs';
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

Needs Node.js 22.12 or newer. For a real Salesforce org, also install
Salesforce CLI (https://developer.salesforce.com/docs/platform/salesforce-cli/guide/setup.html)
and sign in with: sf org login web --alias my-org --set-default`);
  process.exit(0);
}

if (!process.argv.includes('--serve-static')) process.argv.push('--serve-static');
process.env.DCAT_WEB_DIST ??= join(here, '..', 'web');

const entry = join(here, '..', 'dist', 'dcat.mjs');
if (!existsSync(entry)) {
  console.error('The DCAT local bundle is missing (dist/dcat.mjs). From a repository checkout, build it with: npm run build:local');
  process.exit(1);
}

await import(pathToFileURL(entry).href);
