import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assessLocalBuild, assetPathFromIndex, bundleIsLocalBuild } from './ensure-local-web.mjs';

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

  it('rejects a missing build', () => {
    const { distDir } = makeBuild('production-v3-local');
    expect(assessLocalBuild(join(distDir, 'missing'), []).fresh).toBe(false);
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
});
