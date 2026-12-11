import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { assessLocalBuild, assetPathFromIndex, bundleIsHostedBuild, bundleIsLocalBuild, localBuildInputs } from './ensure-local-web.mjs';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeBuild(buster: string) {
  const root = mkdtempSync(join(tmpdir(), 'dcat-ensure-web-'));
  tempDirs.push(root);
  const distDir = join(root, 'dist-local');
  const srcDir = join(root, 'src');
  mkdirSync(join(distDir, 'assets'), { recursive: true });
  mkdirSync(srcDir);
  writeFileSync(join(distDir, 'index.html'), '<script type="module" crossorigin src="/assets/index-abc123.js"></script>');
  writeFileSync(join(distDir, 'assets/index-abc123.js'), `buster:\`${buster}\``);
  const source = join(srcDir, 'main.tsx');
  writeFileSync(source, 'export const ui = true;');
  const past = new Date('2026-01-01T00:00:00Z');
  utimesSync(join(distDir, 'index.html'), past, past);
  utimesSync(join(distDir, 'assets/index-abc123.js'), past, past);
  utimesSync(source, past, past);
  return { distDir, source };
}

describe('assessLocalBuild', () => {
  it('accepts a production local build newer than its sources', () => {
    const { distDir, source } = makeBuild('production-v3-local');
    expect(assessLocalBuild(distDir, [source])).toEqual({ fresh: true, reason: '' });
  });

  it('rejects a hosted bundle in the local build directory', () => {
    const { distDir, source } = makeBuild('hosted-v3-hosted');
    expect(assessLocalBuild(distDir, [source]).fresh).toBe(false);
  });

  it('rejects a production-mode bundle built with hosted behaviour', () => {
    // MODE alone says production; the sentinel proves isHosted() was true.
    const { distDir, source } = makeBuild('production-v3-hosted');
    expect(assessLocalBuild(distDir, [source]).fresh).toBe(false);
  });

  it('rejects a bundle without the local sentinel', () => {
    const { distDir, source } = makeBuild('production-v3');
    expect(assessLocalBuild(distDir, [source]).fresh).toBe(false);
  });

  it('rejects a build older than a changed source', () => {
    const { distDir, source } = makeBuild('production-v3-local');
    const later = new Date('2026-01-02T00:00:00Z');
    utimesSync(source, later, later);
    expect(assessLocalBuild(distDir, [source]).fresh).toBe(false);
  });

  it('rejects a build whose referenced stylesheet is missing', () => {
    const { distDir, source } = makeBuild('production-v3-local');
    writeFileSync(join(distDir, 'index.html'), '<script type="module" crossorigin src="/assets/index-abc123.js"></script><link rel="stylesheet" href="/assets/index-xyz789.css">');
    expect(assessLocalBuild(distDir, [source]).fresh).toBe(false);
  });

  it('tracks the highest-priority production env file as a build input', () => {
    const root = mkdtempSync(join(tmpdir(), 'dcat-ensure-web-inputs-'));
    tempDirs.push(root);
    expect(localBuildInputs(root)).toContain(join(root, 'apps/web/.env.production.local'));
  });

  it('rejects a missing build', () => {
    const { distDir } = makeBuild('production-v3-local');
    expect(assessLocalBuild(join(distDir, 'missing'), []).fresh).toBe(false);
  });
});

/** Stage a throwaway repo root whose Vite entry is a stub, then run the real script in it. */
function stageScriptRoot(viteBody: string) {
  const root = mkdtempSync(join(tmpdir(), 'dcat-ensure-web-run-'));
  tempDirs.push(root);
  mkdirSync(join(root, 'scripts'), { recursive: true });
  copyFileSync(join(dirname(fileURLToPath(import.meta.url)), 'ensure-local-web.mjs'), join(root, 'scripts/ensure-local-web.mjs'));
  mkdirSync(join(root, 'apps/web/src'), { recursive: true });
  writeFileSync(join(root, 'apps/web/src/main.tsx'), 'export const ui = true;');
  mkdirSync(join(root, 'node_modules/vite/bin'), { recursive: true });
  writeFileSync(join(root, 'node_modules/vite/bin/vite.js'), viteBody);
  return root;
}

function runStagedScript(root: string, env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [join(root, 'scripts/ensure-local-web.mjs')], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 60_000,
  });
}

describe('ensure-local-web script', () => {
  it('releases the build lock when the Vite build fails', () => {
    const root = stageScriptRoot('process.exit(3);');
    const result = runStagedScript(root);
    expect(result.status).toBe(3);
    expect(existsSync(join(root, 'apps/web/.dist-local-build.lock'))).toBe(false);
  });

  it('forces local behaviour for the Vite child even when VITE_HOSTED is ambient', () => {
    const root = stageScriptRoot(`
      const fs = require('node:fs');
      const path = require('node:path');
      const dist = path.join(process.cwd(), 'apps/web/dist-local');
      fs.mkdirSync(path.join(dist, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(dist, 'index.html'), '<script type="module" src="/assets/index-abc.js"></script>');
      fs.writeFileSync(path.join(dist, 'assets/index-abc.js'), 'production-v3-local');
      fs.writeFileSync(path.join(process.cwd(), 'vite-hosted-env.txt'), String(process.env.VITE_HOSTED));
    `);
    const result = runStagedScript(root, { VITE_HOSTED: 'true' });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(root, 'vite-hosted-env.txt'), 'utf8')).toBe('false');
  });
});

describe('bundle helpers', () => {
  it('reads the entry asset and the local sentinel', () => {
    expect(assetPathFromIndex('<script src="/assets/app-1.js"></script>')).toBe('/assets/app-1.js');
    expect(assetPathFromIndex('<p>none</p>')).toBeNull();
    expect(bundleIsLocalBuild('x `production-v9-local` y')).toBe(true);
    expect(bundleIsLocalBuild('x `production-v9-hosted` y')).toBe(false);
    expect(bundleIsLocalBuild('x `hosted-v9-local` y')).toBe(false);
    expect(bundleIsLocalBuild('no marker')).toBe(false);
  });

  it('recognizes hosted bundles and rejects wrong-mode contamination', () => {
    expect(bundleIsHostedBuild('x `hosted-v9-hosted` y')).toBe(true);
    expect(bundleIsHostedBuild('x `production-v9-hosted` y')).toBe(true);
    // Shell env can flip VITE_HOSTED under --mode hosted; such a bundle is
    // local-behaviour wearing the hosted output path and must not ship.
    expect(bundleIsHostedBuild('x `hosted-v9-local` y')).toBe(false);
    expect(bundleIsHostedBuild('x `production-v9-local` y')).toBe(false);
    expect(bundleIsHostedBuild('`hosted-v9-hosted` and `production-v9-local`')).toBe(false);
    expect(bundleIsHostedBuild('no marker')).toBe(false);
  });
});
