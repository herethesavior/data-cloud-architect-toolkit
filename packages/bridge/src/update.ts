import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CliError, safeErrorMessage } from '@dcat/salesforce-cli';
import { createNodeCommandRunner, npmInvocation, type CommandRunner } from './install.ts';

const BRIDGE_PACKAGE = '@dcat-toolkit/bridge';
/** npm dist-tags resolve to an exact release; only that release may be installed and launched. */
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export interface PreparedBridgeUpdate {
  version: string;
  /** Resolves only when the replacement has spawned and answered a first relay poll. */
  complete: () => Promise<void>;
}

interface DetachedChild {
  pid?: number;
  once(event: 'spawn', listener: () => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  unref(): void;
}

/** Lock and handshake files live under `<homeDir>/.dcat`; injectable so tests never touch the real bridge state. */
function bridgeStatePath(homeDir: string, file: string): string {
  return join(homeDir, '.dcat', file);
}

function lockHolderPid(lockPath: string): number | null {
  try {
    const pid = Number.parseInt(readFileSync(lockPath, 'utf8'), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

type SpawnDetached = (
  command: string,
  args: readonly string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    detached: boolean;
    stdio: 'ignore';
    windowsHide: boolean;
  },
) => DetachedChild;

export interface UpdateOptions {
  logger?: (message: string) => void;
  env?: NodeJS.ProcessEnv;
  runner?: CommandRunner;
  timeoutMs?: number;
  /** How long to wait for the replacement's first successful relay poll. */
  readyTimeoutMs?: number;
  /** Log-level flags from the current process, so the replacement keeps the same verbosity. */
  logArgs?: readonly string[];
  spawnDetached?: SpawnDetached;
  signal?: AbortSignal;
  /** Home directory holding `.dcat` state; defaults to the OS home. */
  homeDir?: string;
}

const defaultSpawnDetached: SpawnDetached = (command, args, options) => spawn(command, args, options);

async function resolvedLatestVersion(runner: CommandRunner, npm: { command: string; args: string[] }, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string> {
  const lookup = await runner.run(npm.command, [...npm.args, 'view', BRIDGE_PACKAGE, 'version', '--json'], env, undefined, signal);
  if (lookup.exitCode !== 0) {
    const detail = safeErrorMessage(new Error(lookup.stderr || lookup.stdout || 'Could not read the latest bridge version.'));
    throw new CliError('COMMAND_FAILED', detail);
  }
  let version: unknown;
  try {
    version = JSON.parse(lookup.stdout.trim());
  } catch {
    throw new CliError('UNEXPECTED_RESPONSE', 'npm did not return a readable bridge version.');
  }
  if (typeof version !== 'string' || !VERSION_PATTERN.test(version)) {
    throw new CliError('UNEXPECTED_RESPONSE', 'npm returned an invalid bridge version.');
  }
  return version;
}

/**
 * Install one resolved release and return the handoff. The caller starts the
 * replacement only after the relay has accepted the result, so a failed POST
 * cannot leave two agents on one token or a stopped bridge with no successor.
 */
export async function prepareBridgeUpdate(options: UpdateOptions = {}): Promise<PreparedBridgeUpdate> {
  const env = options.env ?? process.env;
  const runner = options.runner ?? createNodeCommandRunner(options.timeoutMs ?? 5 * 60_000);
  const logger = options.logger ?? (() => {});
  const spawnDetached = options.spawnDetached ?? defaultSpawnDetached;
  const npm = npmInvocation(env);
  const version = await resolvedLatestVersion(runner, npm, env, options.signal);

  const install = await runner.run(
    npm.command,
    [...npm.args, 'install', '-g', `${BRIDGE_PACKAGE}@${version}`],
    env,
    undefined,
    options.signal,
  );
  if (install.exitCode !== 0) {
    const detail = safeErrorMessage(new Error(
      install.stderr || install.stdout || 'Could not install the latest bridge.',
    ));
    throw new CliError('COMMAND_FAILED', detail);
  }

  const readyTimeoutMs = options.readyTimeoutMs ?? 60_000;
  const homeDir = options.homeDir ?? homedir();
  const lockPath = bridgeStatePath(homeDir, 'bridge.lock');
  return {
    version,
    complete: () => new Promise<void>((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(new CliError('TIMEOUT', 'Bridge update handoff was cancelled.'));
        return;
      }
      // The replacement writes this file after its first successful relay
      // poll. Resolving on `spawn` alone would declare success even when the
      // replacement dies immediately (bad package, revoked pairing), leaving
      // no bridge serving while the old process exits on the handoff.
      const sentinelPath = bridgeStatePath(homeDir, `.update-ready-${randomBytes(8).toString('hex')}`);
      let child: DetachedChild;
      try {
        child = spawnDetached(
          npm.command,
          [...npm.args, 'exec', '--yes', `--package=${BRIDGE_PACKAGE}@${version}`, '--', 'dcat-bridge', 'start', ...(options.logArgs ?? [])],
          {
            cwd: process.cwd(),
            env: {
              ...env,
              DCAT_BRIDGE_READY_SENTINEL: sentinelPath,
              // Lets the replacement take the single-instance lock from this
              // process instead of refusing to start while we wait for it.
              DCAT_BRIDGE_HANDOFF_FROM: String(process.pid),
            },
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
          },
        );
      } catch (error) {
        reject(error);
        return;
      }
      let settled = false;
      let pollTimer: ReturnType<typeof setInterval> | undefined;
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => {
        finish(() => reject(new CliError('TIMEOUT', 'Bridge update handoff was cancelled.')));
      };
      const finish = (complete: () => void) => {
        if (settled) return;
        settled = true;
        if (pollTimer) clearInterval(pollTimer);
        if (deadlineTimer) clearTimeout(deadlineTimer);
        options.signal?.removeEventListener('abort', onAbort);
        complete();
      };
      // Shutdown must reach the ready wait: listen for abort from the start
      // so Ctrl+C does not sit out the full ready deadline.
      options.signal?.addEventListener('abort', onAbort, { once: true });
      child.once('error', (error) => {
        finish(() => reject(error));
      });
      // Arm the deadline from the start (not on 'spawn'): a spawn that
      // emits neither 'spawn' nor 'error' must still settle. The timer
      // stays ref'd on purpose: it is the only handle left while the relay
      // loop waits here, and an unref'd deadline would let this process
      // exit before the handoff settles.
      deadlineTimer = setTimeout(() => {
        finish(() => {
          const holder = lockHolderPid(lockPath);
          if (holder !== null && holder !== process.pid && pidAlive(holder)) {
            // The replacement took the lock and is alive but never became
            // ready (e.g. the relay is unreachable): it owns the token
            // now, so succeed and let this process exit instead of
            // serving as a second bridge.
            resolve();
            return;
          }
          // The replacement never took the lock, or took it and died:
          // reclaim it so this process remains the one instance.
          try { unlinkSync(lockPath); } catch { /* Already gone. */ }
          try { writeFileSync(lockPath, String(process.pid)); } catch { /* Best effort. */ }
          reject(new CliError(
            'COMMAND_FAILED',
            `Replacement bridge ${version} did not become ready within ${Math.round(readyTimeoutMs / 1_000)} seconds. The previous bridge keeps serving.`,
          ));
        });
      }, readyTimeoutMs);
      child.once('spawn', () => {
        if (settled) {
          // Settled before spawn (abort/deadline): never let the detached
          // replacement hold this process's event loop open.
          child.unref();
          return;
        }
        child.unref();
        logger(`Bridge update ${version} installed. Starting the replacement bridge.`);
        pollTimer = setInterval(() => {
          if (!existsSync(sentinelPath)) return;
          try {
            unlinkSync(sentinelPath);
          } catch { /* Best-effort cleanup of our own handshake file. */ }
          finish(() => resolve());
        }, 200);
      });
    }),
  };
}
