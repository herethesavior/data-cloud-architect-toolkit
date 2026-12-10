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

const SPAWN_TIMEOUT_MS = 15_000;

function npmVersion() {
  const execPath = process.env.npm_execpath;
  // On Windows `npm` is a .cmd shim that spawnSync(shell:false) cannot run,
  // which made a direct `node scripts/doctor.mjs` falsely report npm as
  // unchecked. Prefer the npm-cli.js bundled with this Node installation.
  const nodeDir = dirname(process.execPath);
  const bundledClis = [
    join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'), // Windows layout
    join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'), // POSIX layout
  ];
  const attempts = execPath
    ? [[process.execPath, [execPath, '--version']]]
    : [
        ...bundledClis.map((cli) => [process.execPath, [cli, '--version']]),
        [process.platform === 'win32' ? 'npm.cmd' : 'npm', ['--version']],
      ];
  for (const [command, args] of attempts) {
    try {
      const result = spawnSync(command, args, { encoding: 'utf8', shell: false, timeout: SPAWN_TIMEOUT_MS });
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
    const result = spawnSync(lookup, ['sf'], { encoding: 'utf8', shell: false, timeout: SPAWN_TIMEOUT_MS });
    if (result.status !== 0) return null;
    const found = result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    // Prefer the .cmd shim (spawnable via cmd.exe) over the extensionless
    // sibling, mirroring the connector's resolver.
    return found.find((path) => path.toLowerCase().endsWith('.cmd')) ?? found[0] ?? null;
  } catch {
    return null;
  }
}

/** Probe `sf --version` so a stale/broken shim is not reported as ready. */
function salesforceCliVersion(sfPath) {
  if (!sfPath) return null;
  try {
    if (sfPath.toLowerCase().endsWith('.cmd')) {
      // A .cmd shim cannot be spawned with shell:false, and cmd.exe argument
      // quoting cannot carry spaced paths through spawnSync. This probe is a
      // local diagnostic over a path from the user's own PATH lookup with a
      // fixed argument; reject anything that could break out of the quotes.
      if (/["\r\n;|&]/.test(sfPath)) return null;
      const result = spawnSync(`"${sfPath}" --version`, { encoding: 'utf8', shell: true, timeout: SPAWN_TIMEOUT_MS });
      return result.status === 0 ? parseVersion(result.stdout) : null;
    }
    const result = spawnSync(sfPath, ['--version'], { encoding: 'utf8', shell: false, timeout: SPAWN_TIMEOUT_MS });
    return result.status === 0 ? parseVersion(result.stdout) : null;
  } catch {
    return null;
  }
}

export function assessSalesforceCli({ path, version }) {
  if (!path) {
    return { level: 'warn', message: 'Not found. Demo mode works without it. For live orgs in hosted mode, the bridge setup command installs it for you; in local mode install it from https://developer.salesforce.com/docs/platform/salesforce-cli/guide/setup.html' };
  }
  if (!version) {
    return { level: 'warn', message: `Found at ${path}, but it did not answer --version. The install may be broken or outdated; reinstall Salesforce CLI before connecting an org.` };
  }
  return { level: 'ok', message: `Found at ${path} (sf v${version.major}.${version.minor}.${version.patch}). You can connect a real org.` };
}

function portIsFree(port) {
  return new Promise((resolvePort) => {
    const server = createServer();
    server.once('error', () => resolvePort(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolvePort(true)));
  });
}

export function parsePort(value) {
  const parsed = Number(value ?? '3847');
  return Number.isInteger(parsed) && parsed >= 1024 && parsed <= 65535 ? parsed : 3847;
}

async function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const port = parsePort(process.env.DCAT_PORT);
  const node = assessNode(parseVersion(process.version));
  const npm = assessNpm(npmVersion());
  const sfPath = salesforceCliPath();
  const sf = assessSalesforceCli({ path: sfPath, version: salesforceCliVersion(sfPath) });
  const free = await portIsFree(port);
  // An empty node_modules directory (interrupted install) must not count.
  const hasNodeModules = existsSync(join(root, 'node_modules', 'vite', 'package.json'));
  // Same freshness rule as `npm start`: an existing but stale or hosted-mode
  // build does not count as ready. An unreadable build warns, never crashes.
  let hasBuild = false;
  try {
    hasBuild = assessLocalBuild(join(root, 'apps', 'web', 'dist-local'), localBuildInputs(root)).fresh;
  } catch { /* hasBuild stays false */ }

  const lines = [
    ['Node.js', node],
    ['npm', npm],
    ['Salesforce CLI', sf],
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
