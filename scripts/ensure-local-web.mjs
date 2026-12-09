// `npm start` serves the built local UI, so it must never serve a stale or
// wrong-mode bundle. This prestart check rebuilds apps/web/dist-local only
// when it is missing, was built with hosted behaviour, or predates a web
// source. Standard library only, like scripts/doctor.mjs.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Source roots Vite bundles into the web app (see vite.config.ts aliases), plus verbatim public assets and env files. */
export function localBuildInputs(root) {
  return [
    join(root, 'apps/web/src'),
    join(root, 'apps/web/public'),
    join(root, 'apps/web/index.html'),
    join(root, 'apps/web/vite.config.ts'),
    join(root, 'apps/web/.env'),
    join(root, 'apps/web/.env.hosted'),
    join(root, 'apps/web/.env.local'),
    join(root, 'apps/web/.env.production'),
    join(root, 'packages/core/src'),
    join(root, 'packages/salesforce-cli/src'),
    join(root, 'packages/data360-api/src'),
    join(root, 'packages/exporters/src'),
    join(root, 'packages/test-fixtures/src'),
  ];
}

/** The entry script tag Vite emits into the built index.html. */
export function assetPathFromIndex(indexHtml) {
  return /<script[^>]+src="(\/assets\/[^"]+\.js)"/.exec(indexHtml)?.[1] ?? null;
}

/**
 * The persisted-cache buster embeds `<mode>-v<N>-<local|hosted>` (main.tsx),
 * where the last segment is the VITE_HOSTED signal folded in by
 * vite.config. A bundle counts as local only when some marker is
 * production+local and none is hosted — probing MODE alone would accept a
 * default-mode build that shell env (`VITE_HOSTED=true`) turned hosted.
 */
export function bundleIsLocalBuild(assetText) {
  const markers = [...assetText.matchAll(/([a-z]+)-v\d+-(local|hosted)/g)];
  return markers.some(([, mode, kind]) => mode === 'production' && kind === 'local')
    && !markers.some(([, , kind]) => kind === 'hosted');
}

function newestMtimeMs(path) {
  let newest = 0;
  const visit = (candidate) => {
    let stat;
    try {
      stat = statSync(candidate);
    } catch {
      return; // Vanished mid-scan: the caller rebuilds instead of crashing.
    }
    if (!stat.isDirectory()) {
      newest = Math.max(newest, stat.mtimeMs);
      return;
    }
    let entries;
    try {
      entries = readdirSync(candidate);
    } catch {
      return;
    }
    for (const entry of entries) visit(join(candidate, entry));
  };
  visit(path);
  return newest;
}

/**
 * A local build is usable only when all three hold: it exists, it was built
 * as local behaviour (not hosted), and no web source is newer than it.
 * Anything else rebuilds instead of serving stale UI.
 */
export function assessLocalBuild(distDir, inputPaths) {
  const indexPath = join(distDir, 'index.html');
  if (!existsSync(indexPath)) return { fresh: false, reason: 'no local web build exists yet' };
  const indexHtml = readFileSync(indexPath, 'utf8');
  const assetPath = assetPathFromIndex(indexHtml);
  if (!assetPath) return { fresh: false, reason: 'the local web build has no entry script' };
  const assetFile = join(distDir, assetPath);
  if (!existsSync(assetFile)) return { fresh: false, reason: 'the local web build is incomplete' };
  if (!bundleIsLocalBuild(readFileSync(assetFile, 'utf8'))) {
    return { fresh: false, reason: 'the existing web build was not made for local mode' };
  }
  const builtAt = Math.max(statSync(indexPath).mtimeMs, statSync(assetFile).mtimeMs);
  const newestInput = inputPaths.filter(existsSync).reduce((max, path) => Math.max(max, newestMtimeMs(path)), 0);
  if (newestInput > builtAt) return { fresh: false, reason: 'web sources changed since the local build' };
  return { fresh: true, reason: '' };
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Serialize concurrent `npm start` rebuilds; Vite empties the output dir. */
function acquireBuildLock(lockDir) {
  for (let attempt = 0; attempt < 240; attempt += 1) {
    try {
      mkdirSync(lockDir);
      return;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      // A lock older than any plausible build belongs to a killed process;
      // steal it instead of blocking every later start.
      try {
        if (Date.now() - statSync(lockDir).mtimeMs > 120_000) {
          rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch { /* Holder released it meanwhile; retry the mkdir. */ }
      sleepSync(250);
    }
  }
  throw new Error(`Timed out waiting for the local web build lock at ${lockDir}. If no build is running, delete it and retry.`);
}

function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const distDir = join(root, 'apps/web/dist-local');
  const inputs = localBuildInputs(root);
  if (assessLocalBuild(distDir, inputs).fresh) return;

  const viteBin = join(root, 'node_modules/vite/bin/vite.js');
  if (!existsSync(viteBin)) {
    console.error('No usable local web build and Vite is not installed. Run: npm install');
    process.exit(1);
  }

  const lockDir = join(root, 'apps/web/.dist-local-build.lock');
  acquireBuildLock(lockDir);
  try {
    // A source edited during a build can still be newer than its output;
    // rebuild once more and then refuse rather than serve a stale bundle.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const assessment = assessLocalBuild(distDir, inputs);
      if (assessment.fresh) return;
      console.log(`Building the local web app (${assessment.reason})...`);
      const result = spawnSync(process.execPath, [viteBin, 'build', '--config', join(root, 'apps/web/vite.config.ts')], {
        cwd: root,
        stdio: 'inherit',
      });
      if (result.status !== 0) process.exit(result.status ?? 1);
    }
    const final = assessLocalBuild(distDir, inputs);
    if (!final.fresh) {
      console.error(`Local web build is still not usable (${final.reason}) after rebuilding. Stop concurrent builds, then run: npm run build`);
      process.exit(1);
    }
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
