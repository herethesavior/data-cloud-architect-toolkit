import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fs = vi.hoisted(() => ({
  chmod: vi.fn(async (_path: string, _mode: number) => {}),
  mkdir: vi.fn(async (_path: string, _options: unknown) => {}),
  readFile: vi.fn(async (_path: string, _encoding: string) => ''),
  rename: vi.fn(async (_from: string, _to: string) => {}),
  writeFile: vi.fn(async (_path: string, _data: string, _options: unknown) => {}),
}));

vi.mock('node:fs/promises', () => fs);
vi.mock('node:os', () => ({ homedir: () => '/home/test' }));
vi.mock('../../../apps/local-connector/src/bridge.ts', () => ({
  runBridge: vi.fn(async (options: { onPaired?: (token: string) => void | Promise<void> }) => {
    await options.onPaired?.('agent-token-1234567890');
  }),
}));
vi.mock('./install.ts', () => ({
  ensureSalesforceCli: vi.fn(async () => ({ installed: true, version: '2.116.6', error: null })),
}));

import { runBridge } from '../../../apps/local-connector/src/bridge.ts';
import { main } from './main.ts';
import { ensureSalesforceCli } from './install.ts';
import { BRIDGE_VERSION } from './version.ts';

describe('@dcat-toolkit/bridge CLI', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fs.readFile.mockResolvedValue('');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('installs/checks the CLI, pairs once, and starts the bridge with saved storage', async () => {
    await main(['setup', '--relay', 'https://dcat.example', '--code', 'PAIR12345678']);

    expect(ensureSalesforceCli).toHaveBeenCalledOnce();
    expect(runBridge).toHaveBeenCalledWith(expect.objectContaining({
      relayUrl: 'https://dcat.example',
      code: 'PAIR12345678',
    }));
    expect(fs.writeFile).toHaveBeenCalledWith(
      expect.stringContaining('bridge.json.tmp-'),
      JSON.stringify({ relayUrl: 'https://dcat.example', token: 'agent-token-1234567890', version: BRIDGE_VERSION }, null, 2),
      { mode: 0o600 },
    );
    expect(fs.rename).toHaveBeenCalledWith(
      expect.stringContaining('bridge.json.tmp-'),
      expect.stringContaining('bridge.json'),
    );
    expect(fs.mkdir).toHaveBeenCalledWith(expect.stringContaining('.dcat'), { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      expect(fs.chmod).toHaveBeenCalledWith(expect.stringContaining('bridge.json'), 0o600);
    }
  });

  it('surfaces a chmod failure on POSIX instead of leaving the token file loose', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'linux' });
    fs.chmod.mockRejectedValueOnce(new Error('EPERM'));
    try {
      await expect(main(['setup', '--relay', 'https://dcat.example', '--code', 'PAIR12345678']))
        .rejects.toThrow('EPERM');
    } finally {
      if (platform) Object.defineProperty(process, 'platform', platform);
    }
  });

  it('restarts from saved pairing without asking for a code or credentials', async () => {
    fs.readFile.mockResolvedValue(JSON.stringify({
      relayUrl: 'https://dcat.example',
      token: 'agent-token-1234567890',
      version: '0.1.0',
    }));

    await main(['start']);

    expect(fs.readFile).toHaveBeenCalledWith(expect.stringContaining('bridge.json'), 'utf8');
    expect(runBridge).toHaveBeenCalledWith(expect.objectContaining({
      relayUrl: 'https://dcat.example',
      token: 'agent-token-1234567890',
    }));
    expect(fs.writeFile).not.toHaveBeenCalled();
  });

  it('rejects a relay URL that is not the base HTTPS site origin', async () => {
    await expect(main(['setup', '--relay', 'http://dcat.example', '--code', 'PAIR12345678']))
      .rejects.toThrow('Use only the base HTTPS site URL');
    expect(runBridge).not.toHaveBeenCalled();
  });

  it('reuses the CLI check from setup and forwards the requested log level', async () => {
    await main(['setup', '--relay', 'https://dcat.example', '--code', 'PAIR12345678', '--verbose']);

    expect(runBridge).toHaveBeenCalledWith(expect.objectContaining({
      logLevel: 'debug',
      state: expect.objectContaining({
        cliStatus: { installed: true, version: '2.116.6', error: null },
      }),
    }));
  });

  it('accepts a quiet log level from the environment', async () => {
    vi.stubEnv('DCAT_BRIDGE_LOG_LEVEL', 'quiet');
    fs.readFile.mockResolvedValue(JSON.stringify({
      relayUrl: 'https://dcat.example',
      token: 'agent-token-1234567890',
      version: '0.1.9',
    }));

    await main(['start']);

    expect(runBridge).toHaveBeenCalledWith(expect.objectContaining({ logLevel: 'quiet' }));
  });

  it('prints formatted startup lines and shares the console sink with the bridge', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    fs.readFile.mockResolvedValue(JSON.stringify({
      relayUrl: 'https://dcat.example',
      token: 'agent-token-1234567890',
      version: '0.1.9',
    }));

    await main(['start']);

    expect(log.mock.calls.map(([line]) => String(line))).toEqual(expect.arrayContaining([
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z INFO  bridge    reconnecting with saved pairing relay=https:\/\/dcat\.example$/),
    ]));
    expect(runBridge).toHaveBeenCalledWith(expect.objectContaining({
      logLevel: 'info',
      logger: expect.any(Function),
    }));
  });

  it('documents the logging controls in help', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await main(['--help']);

    expect(log.mock.calls.map(([line]) => String(line)).join('\n'))
      .toContain('--verbose');
    expect(log.mock.calls.map(([line]) => String(line)).join('\n'))
      .toContain('DCAT_BRIDGE_LOG_LEVEL=quiet');
  });
});
