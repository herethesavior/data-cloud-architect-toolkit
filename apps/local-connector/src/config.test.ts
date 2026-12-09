import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.ts';

describe('loadConfig', () => {
  it('defaults to the repository local web dist', () => {
    const config = loadConfig({}, []);
    expect(config.webDist.replaceAll('\\', '/')).toContain('apps/web/dist-local');
    expect(config.port).toBe(3847);
    expect(config.serveStatic).toBe(false);
  });

  it('reports the owning package version and honours the DCAT_VERSION override', () => {
    const rootPackage = JSON.parse(
      readFileSync(fileURLToPath(new URL('../../../package.json', import.meta.url)), 'utf8'),
    ) as { version: string };
    expect(loadConfig({}, []).version).toBe(rootPackage.version);
    expect(loadConfig({ DCAT_VERSION: '9.9.9' }, []).version).toBe('9.9.9');
  });

  it('honours DCAT_WEB_DIST so the packaged local app can serve its bundled UI', () => {
    const web = join('some', 'packaged', 'web');
    const config = loadConfig({ DCAT_WEB_DIST: web }, ['--serve-static']);
    expect(config.webDist).toBe(resolve(web));
    expect(config.serveStatic).toBe(true);
  });

  it('falls back to 3847 for an invalid port', () => {
    expect(loadConfig({ DCAT_PORT: 'nope' }, []).port).toBe(3847);
    expect(loadConfig({ DCAT_PORT: '4000' }, []).port).toBe(4000);
  });
});
