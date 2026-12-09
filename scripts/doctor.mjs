// First-run checker for the local DCAT app: verifies Node, npm, Salesforce CLI,
// the local port, and build state, then prints the exact next command to run.
// Standard library only, so it works before `npm install` has run.

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assessLocalBuild, localBuildInputs } from './ensure-local-web.mjs';

export function parseVersion(text) {
  const match = /v?(\d+)\.(\d+)\.(\d+)/.exec(text ?? '');
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

function atLeast(version, [major, minor, patch]) {
  if (version.major !== major) return version.major > major;
  if (version.minor !== minor) return version.minor > minor;
  return version.patch >= patch;
}

// Mirrors "engines" in the root package.json (^22.22.2 || ^24.15.0 || >=26.0.0).
function satisfiesEngines({ major, minor, patch }) {
  if (major === 22) return minor > 22 || (minor === 22 && patch >= 2);
  if (major === 24) return minor >= 15;
  return major >= 26;
}

export function assessNode(version) {
  if (!version) return { level: 'fail', message: 'Node.js was not detected. Install the current LTS from https://nodejs.org then reopen your terminal.' };
  const label = `Node.js v${version.major}.${version.minor}.${version.patch} detected.`;
  if (satisfiesEngines(version)) return { level: 'ok', message: `${label} This version is supported.` };
  if (atLeast(version, [22, 12, 0])) {
    return { level: 'warn', message: `${label} The hosted bridge accepts it, but the local app prefers a current LTS patch (22.22+, 24.15+, or 26+). Upgrading avoids npm warnings.` };
  }
  return { level: 'fail', message: `${label} DCAT needs Node.js 22.12 or newer. Install the current LTS from https://nodejs.org then reopen your terminal.` };
}

export function assessNpm(version) {
  if (!version) return { level: 'warn', message: 'npm could not be checked. run: npm --version' };
  const label = `npm ${version.major}.${version.minor}.${version.patch} detected.`;
  if (version.major >= 10) return { level: 'ok', message: `${label} This version is supported.` };
  return { level: 'warn', message: `${label} DCAT expects npm 10 or newer. Updating Node.js to the latest LTS updates npm too.` };
}

export function nextSteps({ hasNodeModules, hasBuild }) {
  const steps = [];
  if (!hasNodeModules) steps.push('npm install');
  if (!hasBuild) steps.push('npm run build');
  steps.push('npm start');
  return steps;
}

function npmVersion() {
  const execPath = process.env.npm_execpath;
  const attempts = execPath
    ? [[process.execPath, [execPath, '--version']]]
    : [[process.platform === 'win32' ? 'npm.cmd' : 'npm', ['--version']]];
  for (const [command, args] of attempts) {
    try {
      const result = spawnSync(command, args, { encoding: 'utf8', shell: false });
      if (result.status === 0) return parseVersion(result.stdout);
    } catch {
      // Fall through to the "could not be checked" warning.
    }
  }
  return null;
}

function salesforceCliPath() {
  try {
    const lookup = process.platform === 'win32' ? 'where.exe' : 'which';
    const result = spawnSync(lookup, ['sf'], { encoding: 'utf8', shell: false });
    if (result.status !== 0) return null;
    return result.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? null;
  } catch {
    return null;
  }
}

function portIsFree(port) {
  return new Promise((resolvePort) => {
    const server = createServer();
    server.once('error', () => resolvePort(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolvePort(true)));
  });
}

function parsePort(value) {
  const parsed = Number(value ?? '3847');
  return Number.isInteger(parsed) && parsed >= 1024 && parsed <= 65535 ? parsed : 3847;
}

async function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const port = parsePort(process.env.DCAT_PORT);
  const node = assessNode(parseVersion(process.version));
  const npm = assessNpm(npmVersion());
  const sfPath = salesforceCliPath();
  const free = await portIsFree(port);
  const hasNodeModules = existsSync(join(root, 'node_modules'));
  // Same freshness rule as `npm start`: an existing but stale or hosted-mode
  // build does not count as ready.
  const hasBuild = assessLocalBuild(join(root, 'apps', 'web', 'dist-local'), localBuildInputs(root)).fresh;

  const lines = [
    ['Node.js', node],
    ['npm', npm],
    ['Salesforce CLI', sfPath
      ? { level: 'ok', message: `Found at ${sfPath}. You can connect a real org.` }
      : { level: 'warn', message: 'Not found. Demo mode works without it. For live orgs in hosted mode, the bridge setup command installs it for you; in local mode install it from https://developer.salesforce.com/docs/platform/salesforce-cli/guide/setup.html' }],
    [`Port ${port}`, free
      ? { level: 'ok', message: `Port ${port} is free for the local app.` }
      : { level: 'warn', message: `Port ${port} is already in use. Stop the other app, or choose another port (see the Getting Started guide).` }],
    ['Local build', hasBuild
      ? { level: 'ok', message: 'The built app is ready in apps/web/dist-local.' }
      : { level: 'warn', message: 'No usable built app yet (missing, stale, or wrong mode). That is normal on a first run; the build step below creates it.' }],
  ];

  console.log('DCAT setup check (local mode)\n');
  for (const [name, result] of lines) {
    const tag = result.level === 'ok' ? 'OK     ' : result.level === 'warn' ? 'CHECK  ' : 'MISSING';
    console.log(`${tag} ${name}: ${result.message}`);
  }

  console.log('\nYour next steps:');
  for (const step of nextSteps({ hasNodeModules, hasBuild })) console.log(`  ${step}`);
  console.log(`Then open http://127.0.0.1:${port} in your browser.`);

  if (node.level === 'fail') process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
