import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.ts';

describe('loadConfig', () => {
  it('defaults to the repository web dist', () => {
    const config = loadConfig({}, []);
    expect(config.webDist.replaceAll('\\', '/')).toContain('apps/web/dist');
    expect(config.port).toBe(3847);
    expect(config.serveStatic).toBe(false);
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
