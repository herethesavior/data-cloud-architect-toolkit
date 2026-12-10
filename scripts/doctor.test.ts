import { assessNode, assessNpm, assessSalesforceCli, nextSteps, parsePort, parseVersion } from './doctor.mjs';

describe('parseVersion', () => {
  it('parses a leading-v version', () => {
    expect(parseVersion('v26.14.0')).toEqual({ major: 26, minor: 14, patch: 0 });
  });

  it('returns null for text without a version', () => {
    expect(parseVersion('not a version')).toBeNull();
    expect(parseVersion(undefined)).toBeNull();
  });
});

describe('assessNode', () => {
  it('accepts the root engines range', () => {
    expect(assessNode({ major: 26, minor: 14, patch: 0 }).level).toBe('ok');
    expect(assessNode({ major: 24, minor: 15, patch: 0 }).level).toBe('ok');
    expect(assessNode({ major: 22, minor: 22, patch: 2 }).level).toBe('ok');
  });

  it('warns for versions the bridge accepts but the local engines do not', () => {
    expect(assessNode({ major: 22, minor: 21, patch: 0 }).level).toBe('warn');
    expect(assessNode({ major: 24, minor: 14, patch: 9 }).level).toBe('warn');
    expect(assessNode({ major: 25, minor: 2, patch: 1 }).level).toBe('warn');
  });

  it('fails below 22.12 and when undetected', () => {
    expect(assessNode({ major: 22, minor: 11, patch: 0 }).level).toBe('fail');
    expect(assessNode({ major: 20, minor: 19, patch: 0 }).level).toBe('fail');
    expect(assessNode(null).level).toBe('fail');
  });
});

describe('assessNpm', () => {
  it('accepts npm 10 and newer', () => {
    expect(assessNpm({ major: 11, minor: 6, patch: 2 }).level).toBe('ok');
    expect(assessNpm({ major: 10, minor: 0, patch: 0 }).level).toBe('ok');
  });

  it('warns for older npm and for an unchecked npm', () => {
    expect(assessNpm({ major: 9, minor: 8, patch: 0 }).level).toBe('warn');
    expect(assessNpm(null).level).toBe('warn');
  });
});

describe('assessSalesforceCli', () => {
  it('only reports ok when the CLI actually answers --version', () => {
    expect(assessSalesforceCli({ path: '/usr/local/bin/sf', version: { major: 2, minor: 159, patch: 7 } }).level).toBe('ok');
    const broken = assessSalesforceCli({ path: '/usr/local/bin/sf', version: null });
    expect(broken.level).toBe('warn');
    expect(broken.message).toMatch(/did not answer/);
  });

  it('warns when Salesforce CLI is not found', () => {
    expect(assessSalesforceCli({ path: null, version: null }).level).toBe('warn');
  });
});

describe('parsePort', () => {
  it('mirrors the connector fallback for invalid or privileged ports', () => {
    expect(parsePort('4000')).toBe(4000);
    expect(parsePort('80')).toBe(3847);
    expect(parsePort('abc')).toBe(3847);
    expect(parsePort(undefined)).toBe(3847);
  });
});

describe('nextSteps', () => {
  it('lists install and build on a fresh folder', () => {
    expect(nextSteps({ hasNodeModules: false, hasBuild: false }))
      .toEqual(['npm install', 'npm run build', 'npm start']);
  });

  it('skips finished steps', () => {
    expect(nextSteps({ hasNodeModules: true, hasBuild: false })).toEqual(['npm run build', 'npm start']);
    expect(nextSteps({ hasNodeModules: true, hasBuild: true })).toEqual(['npm start']);
  });
});
