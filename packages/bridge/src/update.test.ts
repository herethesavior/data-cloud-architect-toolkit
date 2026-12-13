import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { CommandResult, CommandRunner } from './install.ts';
import { prepareBridgeUpdate } from './update.ts';

/**
 * Every update runs against a throwaway home. The handoff reads and rewrites
 * `<home>/.dcat/bridge.lock` at its deadline, so pointing it at the real
 * home would make the outcome depend on (and mutate!) a bridge the
 * developer happens to be running.
 */
function tempHome(): string {
  return mkdtempSync(join(tmpdir(), 'dcat-bridge-update-'));
}

function lockPathIn(homeDir: string): string {
  return join(homeDir, '.dcat', 'bridge.lock');
}

function runner(results: Array<{ stdout?: string; stderr?: string; exitCode?: number }>): CommandRunner {
  const run = vi.fn(async (): Promise<CommandResult> => {
    const next = results.shift() ?? { stdout: '', stderr: '', exitCode: 0 };
    return { stdout: next.stdout ?? '', stderr: next.stderr ?? '', exitCode: next.exitCode ?? 0 };
  });
  return { run };
}

function callArgs(commandRunner: CommandRunner, index: number): string[] {
  const call = vi.mocked(commandRunner.run).mock.calls[index];
  if (!call) throw new Error(`Missing runner call ${index}`);
  return [...call[1]];
}

function detachedChild() {
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const child = {
    unref: vi.fn(),
    once: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      listeners.set(event, listener);
      return child;
    }),
    emit(event: string, ...args: unknown[]) {
      listeners.get(event)?.(...args);
    },
  };
  return child;
}

describe('bridge self-update', () => {
  it('installs one resolved version and starts that exact version on handoff', async () => {
    const commandRunner = runner([
      { stdout: '"0.2.2"' },
      { stdout: 'added 1 package' },
    ]);
    const child = detachedChild();
    const spawnDetached = vi.fn((_command: string, _args: readonly string[], _options: unknown) => child);
    const logger = vi.fn();

    const update = await prepareBridgeUpdate({
      env: { PATH: '/usr/bin' }, homeDir: tempHome(),
      runner: commandRunner,
      spawnDetached,
      logger,
      logArgs: ['--verbose'],
    });

    expect(update.version).toBe('0.2.2');
    expect(spawnDetached).not.toHaveBeenCalled();
    expect(callArgs(commandRunner, 0)).toEqual(expect.arrayContaining(['view', '@dcat-toolkit/bridge', 'version', '--json']));
    expect(callArgs(commandRunner, 1)).toEqual(expect.arrayContaining(['install', '-g', '@dcat-toolkit/bridge@0.2.2']));

    const completion = update.complete();
    child.emit('spawn');
    // The replacement signals readiness by writing the sentinel the handoff
    // passed through the environment after its first successful relay poll.
    const spawnOptions = vi.mocked(spawnDetached).mock.calls[0]?.[2] as { env: NodeJS.ProcessEnv };
    const sentinelPath = spawnOptions.env.DCAT_BRIDGE_READY_SENTINEL!;
    mkdirSync(dirname(sentinelPath), { recursive: true });
    writeFileSync(sentinelPath, 'ready\n');
    await expect(completion).resolves.toBeUndefined();

    expect(spawnDetached).toHaveBeenCalledOnce();
    const [command, args, options] = vi.mocked(spawnDetached).mock.calls[0]!;
    expect(command).toBeTruthy();
    expect(args).toContain('--package=@dcat-toolkit/bridge@0.2.2');
    expect(args).toContain('--verbose');
    expect(options).toMatchObject({ detached: true, stdio: 'ignore', windowsHide: true });
    expect(child.unref).toHaveBeenCalledOnce();
    expect(logger).toHaveBeenCalledWith(expect.stringContaining('0.2.2'));
  });

  it('rejects the handoff promptly when shutdown aborts signal during the ready wait', async () => {
    const commandRunner = runner([{ stdout: '"0.2.2"' }, { stdout: 'added 1 package' }]);
    const child = detachedChild();
    const spawnDetached = vi.fn((_command: string, _args: readonly string[], _options: unknown) => child);
    const controller = new AbortController();
    const update = await prepareBridgeUpdate({
      env: { PATH: '/usr/bin' },
      homeDir: tempHome(),
      runner: commandRunner,
      spawnDetached,
      signal: controller.signal,
      readyTimeoutMs: 30_000,
    });
    const completion = update.complete();
    completion.catch(() => undefined);
    child.emit('spawn');
    controller.abort();
    const settled = await Promise.race([
      completion.then(() => 'resolved', () => 'rejected'),
      new Promise<string>((resolve) => { setTimeout(() => resolve('pending'), 500); }),
    ]);
    expect(settled).toBe('rejected');
  });

  it('passes its own pid to the replacement so it can take over the lock', async () => {
    const child = detachedChild();
    const spawnDetached = vi.fn((_command: string, _args: readonly string[], _options: unknown) => child);
    const update = await prepareBridgeUpdate({
      env: { PATH: '/usr/bin' }, homeDir: tempHome(),
      runner: runner([{ stdout: '"0.2.2"' }, {}]),
      spawnDetached,
    });

    const completion = update.complete();
    child.emit('spawn');
    const spawnOptions = vi.mocked(spawnDetached).mock.calls[0]?.[2] as { env: NodeJS.ProcessEnv };
    expect(spawnOptions.env.DCAT_BRIDGE_HANDOFF_FROM).toBe(String(process.pid));
    const sentinelPath = spawnOptions.env.DCAT_BRIDGE_READY_SENTINEL!;
    mkdirSync(dirname(sentinelPath), { recursive: true });
    writeFileSync(sentinelPath, 'ready\n');
    await expect(completion).resolves.toBeUndefined();
  });

  it('reclaims the lock file when the replacement took it and then died', async () => {
    const homeDir = tempHome();
    const lockPath = lockPathIn(homeDir);
    const child = detachedChild();
    mkdirSync(dirname(lockPath), { recursive: true });
    writeFileSync(lockPath, '999999937\n');
    const update = await prepareBridgeUpdate({
      env: { PATH: '/usr/bin' }, homeDir,
      runner: runner([{ stdout: '"0.2.2"' }, {}]),
      spawnDetached: () => child,
      readyTimeoutMs: 300,
    });

    const completion = update.complete();
    child.emit('spawn');
    await expect(completion).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
    // The dead replacement's pid is gone from the lock: this process holds
    // it again so a manual start cannot create a second bridge.
    expect(readFileSync(lockPath, 'utf8').trim()).toBe(String(process.pid));
  });

  it('hands off when a live replacement holds the lock but never signals ready', async () => {
    const homeDir = tempHome();
    const lockPath = lockPathIn(homeDir);
    const child = detachedChild();
    mkdirSync(dirname(lockPath), { recursive: true });
    // A separate live process holds the lock, as a replacement that started
    // but never reached its first relay poll would.
    const { spawn } = await import('node:child_process');
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], { stdio: 'ignore' });
    try {
      writeFileSync(lockPath, `${holder.pid}\n`);
      const update = await prepareBridgeUpdate({
        env: { PATH: '/usr/bin' }, homeDir,
        runner: runner([{ stdout: '"0.2.2"' }, {}]),
        spawnDetached: () => child,
        readyTimeoutMs: 300,
      });

      const completion = update.complete();
      child.emit('spawn');
      // The replacement owns the lock and the token now; succeeding (and
      // letting this process exit) beats serving as a second bridge.
      await expect(completion).resolves.toBeUndefined();
    } finally {
      holder.kill();
    }
  });

  it('keeps serving with the old bridge when the replacement never becomes ready', async () => {
    const child = detachedChild();
    const update = await prepareBridgeUpdate({
      env: { PATH: '/usr/bin' }, homeDir: tempHome(),
      runner: runner([{ stdout: '"0.2.2"' }, {}]),
      spawnDetached: () => child,
      readyTimeoutMs: 300,
    });

    const completion = update.complete();
    child.emit('spawn');
    await expect(completion).rejects.toMatchObject({ code: 'COMMAND_FAILED' });
  });

  it('refuses to install when npm cannot return a valid version', async () => {
    await expect(prepareBridgeUpdate({
      env: { PATH: '/usr/bin' }, homeDir: tempHome(),
      runner: runner([{ stdout: 'not json' }]),
      spawnDetached: vi.fn(),
    })).rejects.toMatchObject({ code: 'UNEXPECTED_RESPONSE' });

    await expect(prepareBridgeUpdate({
      env: { PATH: '/usr/bin' }, homeDir: tempHome(),
      runner: runner([{ stdout: '"latest"', exitCode: 1 }]),
      spawnDetached: vi.fn(),
    })).rejects.toMatchObject({ code: 'COMMAND_FAILED' });

    await expect(prepareBridgeUpdate({
      env: { PATH: '/usr/bin' }, homeDir: tempHome(),
      runner: runner([{ stdout: '"../../evil"' }]),
      spawnDetached: vi.fn(),
    })).rejects.toMatchObject({ code: 'UNEXPECTED_RESPONSE' });
  });

  it('does not start a replacement when installation fails', async () => {
    const commandRunner = runner([
      { stdout: '"0.2.2"' },
      { stderr: 'EACCES', exitCode: 1 },
    ]);
    const spawnDetached = vi.fn();

    await expect(prepareBridgeUpdate({
      env: { PATH: '/usr/bin' }, homeDir: tempHome(),
      runner: commandRunner,
      spawnDetached,
    })).rejects.toMatchObject({ code: 'COMMAND_FAILED' });

    expect(spawnDetached).not.toHaveBeenCalled();
  });

  it('reports synchronous and asynchronous spawn failures through the handoff', async () => {
    const sync = await prepareBridgeUpdate({
      env: { PATH: '/usr/bin' }, homeDir: tempHome(),
      runner: runner([{ stdout: '"0.2.2"' }, {}]),
      spawnDetached: () => {
        throw new Error('spawn failed');
      },
    });
    await expect(sync.complete()).rejects.toThrow('spawn failed');

    const child = detachedChild();
    const asyncUpdate = await prepareBridgeUpdate({
      env: { PATH: '/usr/bin' }, homeDir: tempHome(),
      runner: runner([{ stdout: '"0.2.2"' }, {}]),
      spawnDetached: () => child,
    });
    const completion = asyncUpdate.complete();
    child.emit('error', new Error('ENOENT'));
    await expect(completion).rejects.toThrow('ENOENT');
    expect(child.unref).not.toHaveBeenCalled();
  });
});
