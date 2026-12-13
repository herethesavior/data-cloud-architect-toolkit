import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fs = vi.hoisted(() => ({
  chmod: vi.fn(async (_path: string, _mode: number) => {}),
  mkdir: vi.fn(async (_path: string, _options: unknown) => {}),
  readFile: vi.fn(async (_path: string, _encoding: string) => ''),
  rename: vi.fn(async (_from: string, _to: string) => {}),
  unlink: vi.fn(async (_path: string) => {}),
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
    // Default fake fs: a successful wx write is immediately readable as the
    // writer's pid, matching real fs.promises semantics for the lock file.
    fs.readFile.mockImplementation(async (path: unknown) =>
      String(path).includes('bridge.lock') ? String(process.pid) : '');
    fs.writeFile.mockImplementation(async (_path: string, _data: string, _options: unknown) => {});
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
    fs.readFile.mockImplementation(async (path: unknown) =>
      String(path).includes('bridge.lock')
        ? String(process.pid)
        : JSON.stringify({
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
    // The single-instance lock writes bridge.lock; only the pairing file must stay untouched.
    expect(fs.writeFile.mock.calls.filter(([path]) => String(path).includes('bridge.json'))).toEqual([]);
  });

  it('refuses to start when another bridge process holds the lock', async () => {
    const { spawn } = await import('node:child_process');
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    try {
      fs.readFile.mockResolvedValue(String(holder.pid));
      fs.writeFile.mockImplementation(async (path: unknown, _data: unknown, options: unknown) => {
        if (String(path).includes('bridge.lock') && (options as { flag?: string })?.flag === 'wx') {
          throw Object.assign(new Error('exists'), { code: 'EEXIST' });
        }
      });

      await expect(main(['start'])).rejects.toThrow('already running');
      expect(runBridge).not.toHaveBeenCalled();
    } finally {
      holder.kill();
      fs.writeFile.mockReset();
      fs.writeFile.mockImplementation(async (_path: string, _data: string, _options: unknown) => {});
    }
  });

  it('refuses to steal a lock whose holder has not written its pid yet', async () => {
    // A concurrent starter creates the lock file before its pid lands in it.
    // An empty read in that window must not be treated as a stale lock:
    // unlinking it would let both starters proceed.
    const { spawn } = await import('node:child_process');
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    try {
      let reads = 0;
      fs.readFile.mockImplementation(async (path: unknown) => {
        if (String(path).includes('bridge.lock')) {
          reads += 1;
          return reads <= 2 ? '' : String(holder.pid);
        }
        return JSON.stringify({
          relayUrl: 'https://dcat.example',
          token: 'agent-token-1234567890',
          version: '0.1.0',
        });
      });
      let lockCreated = false;
      fs.writeFile.mockImplementation(async (path: unknown, _data: unknown, options: unknown) => {
        if (String(path).includes('bridge.lock') && (options as { flag?: string })?.flag === 'wx') {
          if (!lockCreated) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
          lockCreated = true;
        }
      });

      await expect(main(['start'])).rejects.toThrow('already running');
      expect(runBridge).not.toHaveBeenCalled();
      expect(fs.unlink).not.toHaveBeenCalledWith(expect.stringContaining('bridge.lock'));
    } finally {
      holder.kill();
      fs.writeFile.mockReset();
      fs.writeFile.mockImplementation(async (_path: string, _data: string, _options: unknown) => {});
      fs.readFile.mockResolvedValue('');
    }
  });

  it('reclaims a lock file left empty by a starter killed mid-create', async () => {
    // A starter killed between wx-create and pid-write leaves an empty file
    // forever. Waiting must not become a permanent brick: after the grace
    // window the empty lock is treated as abandoned and reclaimed.
    let lockContent = '';
    fs.readFile.mockImplementation(async (path: unknown) => {
      if (String(path).includes('bridge.lock')) return lockContent;
      return JSON.stringify({
        relayUrl: 'https://dcat.example',
        token: 'agent-token-1234567890',
        version: '0.1.0',
      });
    });
    let lockAttempts = 0;
    fs.writeFile.mockImplementation(async (path: unknown, data: unknown, options: unknown) => {
      if (String(path).includes('bridge.lock') && (options as { flag?: string })?.flag === 'wx') {
        lockAttempts += 1;
        if (lockAttempts === 1) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
        lockContent = String(data);
      }
    });

    await main(['start']);

    expect(runBridge).toHaveBeenCalled();
    expect(fs.unlink).toHaveBeenCalledWith(expect.stringContaining('bridge.lock'));
  }, 15_000);

  it('refuses to run when the lock path no longer names this process after create', async () => {
    // Late-writer race: this starter's wx write landed on an inode another
    // starter already unlinked and replaced. The path now names that other
    // pid, so post-write verification must abort instead of double-running.
    let replaced = false;
    fs.readFile.mockImplementation(async (path: unknown) => {
      if (String(path).includes('bridge.lock')) return replaced ? '424242' : '';
      return JSON.stringify({
        relayUrl: 'https://dcat.example',
        token: 'agent-token-1234567890',
        version: '0.1.0',
      });
    });
    let lockAttempts = 0;
    fs.writeFile.mockImplementation(async (path: unknown, _data: unknown, options: unknown) => {
      if (String(path).includes('bridge.lock') && (options as { flag?: string })?.flag === 'wx') {
        lockAttempts += 1;
        if (lockAttempts === 1) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
        replaced = true;
      }
    });

    await expect(main(['start'])).rejects.toThrow('already running');
    expect(runBridge).not.toHaveBeenCalled();
  }, 15_000);

  it('takes over the lock from its named predecessor during an update handoff', async () => {
    const { spawn } = await import('node:child_process');
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    try {
      // The predecessor is alive and still holds bridge.lock, but this
      // process is its designated replacement: it must steal the lock from
      // exactly that pid instead of refusing to start.
      vi.stubEnv('DCAT_BRIDGE_HANDOFF_FROM', String(holder.pid));
      vi.stubEnv('DCAT_BRIDGE_READY_SENTINEL', '/home/test/.dcat/.update-ready-test');
      let lockContent = `${holder.pid}\n`;
      fs.readFile.mockImplementation(async (path: unknown) => {
        if (String(path).includes('bridge.lock')) return lockContent;
        return JSON.stringify({
          relayUrl: 'https://dcat.example',
          token: 'agent-token-1234567890',
          version: '0.1.0',
        });
      });
      let lockAttempts = 0;
      fs.writeFile.mockImplementation(async (path: unknown, data: unknown, options: unknown) => {
        if (String(path).includes('bridge.lock') && (options as { flag?: string })?.flag === 'wx') {
          lockAttempts += 1;
          if (lockAttempts === 1) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
          lockContent = String(data);
        }
      });

      await main(['start']);

      expect(runBridge).toHaveBeenCalled();
      expect(fs.unlink).toHaveBeenCalledWith(expect.stringContaining('bridge.lock'));
    } finally {
      holder.kill();
      fs.writeFile.mockReset();
      fs.writeFile.mockImplementation(async (_path: string, _data: string, _options: unknown) => {});
      fs.readFile.mockResolvedValue('');
    }
  });

  it('rejects a relay URL that is not the base HTTPS site origin', async () => {
    await expect(main(['setup', '--relay', 'http://dcat.example', '--code', 'PAIR12345678']))
      .rejects.toThrow('Use only the base HTTPS site URL');
    expect(runBridge).not.toHaveBeenCalled();
  });

  it('redeems the pairing code before the potentially slow CLI install', async () => {
    // A first-time Salesforce CLI install can outlast the 10-minute pairing
    // code lifetime; redeeming first (the saved token also persists the
    // pairing if the install then fails) keeps setup from expiring the
    // code the user already pasted into their command.
    const order: string[] = [];
    vi.mocked(ensureSalesforceCli).mockImplementationOnce(async () => {
      order.push('ensure');
      return { installed: true, version: '2.116.6', error: null };
    });
    vi.mocked(runBridge).mockImplementationOnce(async (options: { onPaired?: (token: string) => void | Promise<void> }) => {
      order.push('pair');
      await options.onPaired?.('agent-token-1234567890');
    });

    await main(['setup', '--relay', 'https://dcat.example', '--code', 'PAIR12345678']);

    expect(order).toEqual(['pair', 'ensure']);
  });

  it('keeps the saved pairing when the post-pairing CLI install fails', async () => {
    vi.mocked(ensureSalesforceCli).mockImplementationOnce(async () => {
      throw new Error('npm install failed. fake');
    });

    await expect(main(['setup', '--relay', 'https://dcat.example', '--code', 'PAIR12345678']))
      .rejects.toThrow('npm install failed');

    // The token was persisted before the install ran, so `start` can
    // reconnect and retry the install without a fresh pairing code.
    expect(fs.writeFile).toHaveBeenCalledWith(
      expect.stringContaining('bridge.json.tmp-'),
      expect.stringContaining('agent-token-1234567890'),
      { mode: 0o600 },
    );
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
    fs.readFile.mockImplementation(async (path: unknown) =>
      String(path).includes('bridge.lock')
        ? String(process.pid)
        : JSON.stringify({
          relayUrl: 'https://dcat.example',
          token: 'agent-token-1234567890',
          version: '0.1.9',
        }));

    await main(['start']);

    expect(runBridge).toHaveBeenCalledWith(expect.objectContaining({ logLevel: 'quiet' }));
  });

  it('prints formatted startup lines and shares the console sink with the bridge', async () => {
    vi.stubEnv('NO_COLOR', '1');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    fs.readFile.mockImplementation(async (path: unknown) =>
      String(path).includes('bridge.lock')
        ? String(process.pid)
        : JSON.stringify({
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

  it('forces colored startup lines and forwards color to the bridge when requested', async () => {
    vi.stubEnv('FORCE_COLOR', '1');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    fs.readFile.mockImplementation(async (path: unknown) =>
      String(path).includes('bridge.lock')
        ? String(process.pid)
        : JSON.stringify({
          relayUrl: 'https://dcat.example',
          token: 'agent-token-1234567890',
          version: '0.1.9',
        }));

    await main(['start', '--color']);

    const lines = log.mock.calls.map(([line]) => String(line));
    expect(lines).toEqual(expect.arrayContaining([
      expect.stringMatching(/^\u001b\[2m\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\u001b\[0m \u001b\[32mINFO \u001b\[0m \u001b\[36mbridge   \u001b\[0m reconnecting with saved pairing \u001b\[2mrelay\u001b\[0m=https:\/\/dcat\.example$/),
    ]));
    expect(runBridge).toHaveBeenCalledWith(expect.objectContaining({ color: true }));
  });

  it('honors --no-color over a forced-color environment for the bridge', async () => {
    vi.stubEnv('FORCE_COLOR', '1');
    fs.readFile.mockImplementation(async (path: unknown) =>
      String(path).includes('bridge.lock')
        ? String(process.pid)
        : JSON.stringify({
          relayUrl: 'https://dcat.example',
          token: 'agent-token-1234567890',
          version: '0.1.9',
        }));

    await main(['start', '--no-color']);

    expect(runBridge).toHaveBeenCalledWith(expect.objectContaining({ color: false }));
  });

  it('documents the logging controls in help', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await main(['--help']);

    expect(log.mock.calls.map(([line]) => String(line)).join('\n'))
      .toContain('--verbose');
    expect(log.mock.calls.map(([line]) => String(line)).join('\n'))
      .toContain('DCAT_BRIDGE_LOG_LEVEL=quiet');
    expect(log.mock.calls.map(([line]) => String(line)).join('\n'))
      .toContain('--no-color');
    expect(log.mock.calls.map(([line]) => String(line)).join('\n'))
      .toContain('FORCE_COLOR=1');
  });
});
