// `npm start` serves the built local UI, so it must never serve a stale or
// wrong-mode bundle. This prestart check rebuilds apps/web/dist-local only
// when it is missing, was built with hosted behaviour, or predates a web
// source. Standard library only, like scripts/doctor.mjs.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
    join(root, 'apps/web/.env.production.local'),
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

/**
 * Mirror guard for hosted builds: the bundle must carry a hosted sentinel
 * and no local one. Ambient shell env can flip VITE_HOSTED under
 * `--mode hosted`, producing a local-behaviour bundle in the hosted output
 * directory; scripts/build-pages.mjs refuses to package those.
 */
export function bundleIsHostedBuild(assetText) {
  const markers = [...assetText.matchAll(/([a-z]+)-v\d+-(local|hosted)/g)];
  return markers.some(([, , kind]) => kind === 'hosted')
    && !markers.some(([, , kind]) => kind === 'local');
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
  // A partially written or pruned build can keep its entry script while
  // losing the stylesheet index.html references; serving it means unstyled UI.
  const stylesheetPath = /<link[^>]+href="(\/assets\/[^"]+\.css)"/.exec(indexHtml)?.[1] ?? null;
  if (stylesheetPath && !existsSync(join(distDir, stylesheetPath))) {
    return { fresh: false, reason: 'the local web build is incomplete' };
  }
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

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function buildLockOwnerPid(lockDir) {
  try {
    const pid = Number.parseInt(readFileSync(join(lockDir, 'owner.json'), 'utf8'), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Serialize concurrent `npm start` rebuilds; Vite empties the output dir.
 *
 * Ownership is the holder's pid, not the lock's age: a legitimate cold build
 * can outlast any fixed stale threshold (and spawnSync blocks this process,
 * so no heartbeat can refresh the lock mid-build). A live holder is waited
 * on however long it takes; only a dead holder — or a lock whose owner
 * never landed and is well past the mkdir-to-write window — is stealable.
 */
export function acquireBuildLock(lockDir, { timeoutMs = 150_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      mkdirSync(lockDir);
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const ownerPid = buildLockOwnerPid(lockDir);
      let steal = false;
      if (ownerPid !== null) {
        steal = !pidAlive(ownerPid);
      } else {
        try {
          steal = Date.now() - statSync(lockDir).mtimeMs > 10_000;
        } catch { /* Holder released it meanwhile; retry the mkdir. */ }
      }
      if (steal) {
        rmSync(lockDir, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for the local web build lock at ${lockDir}. If no build is running, delete it and retry.`);
      }
      sleepSync(250);
    }
  }
  try {
    writeFileSync(join(lockDir, 'owner.json'), `${process.pid}\n`);
  } catch (error) {
    // Never leak an ownerless lock dir we just created: later runs can only
    // steal it via the 10s age rule, delaying the next start. Cleanup is
    // best-effort — the original write error is the one to surface.
    try {
      rmSync(lockDir, { recursive: true, force: true });
    } catch { /* Best effort; the write error below is authoritative. */ }
    throw error;
  }
}

/** Release only our own lock; a process that stole a dead lock keeps its ownership. */
export function releaseBuildLock(lockDir) {
  if (buildLockOwnerPid(lockDir) === process.pid) {
    rmSync(lockDir, { recursive: true, force: true });
  }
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
  // process.exit() inside try skips finally, leaking the lock and bricking
  // every later start; carry the status out and exit after cleanup instead.
  let exitCode = 0;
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
        // A local build must stay local even when the caller's shell exported
        // VITE_HOSTED=true for hosted work; inheriting it rebuilds a hosted
        // bundle forever and assessLocalBuild keeps rejecting it.
        env: { ...process.env, VITE_HOSTED: 'false' },
      });
      if (result.status !== 0) {
        exitCode = result.status ?? 1;
        break;
      }
    }
    if (exitCode === 0) {
      const final = assessLocalBuild(distDir, inputs);
      if (!final.fresh) {
        console.error(`Local web build is still not usable (${final.reason}) after rebuilding. Stop concurrent builds, then run: npm run build`);
        exitCode = 1;
      }
    }
  } finally {
    releaseBuildLock(lockDir);
  }
  if (exitCode !== 0) process.exit(exitCode);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
