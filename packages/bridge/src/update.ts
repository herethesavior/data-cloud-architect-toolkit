import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, unlinkSync } from 'node:fs';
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
  once(event: 'spawn', listener: () => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  unref(): void;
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
  return {
    version,
    complete: () => new Promise<void>((resolve, reject) => {
      // The replacement writes this file after its first successful relay
      // poll. Resolving on `spawn` alone would declare success even when the
      // replacement dies immediately (bad package, revoked pairing), leaving
      // no bridge serving while the old process exits on the handoff.
      const sentinelPath = join(homedir(), '.dcat', `.update-ready-${randomBytes(8).toString('hex')}`);
      let child: DetachedChild;
      try {
        child = spawnDetached(
          npm.command,
          [...npm.args, 'exec', '--yes', `--package=${BRIDGE_PACKAGE}@${version}`, '--', 'dcat-bridge', 'start', ...(options.logArgs ?? [])],
          {
            cwd: process.cwd(),
            env: { ...env, DCAT_BRIDGE_READY_SENTINEL: sentinelPath },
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
      const finish = (complete: () => void) => {
        if (settled) return;
        settled = true;
        if (pollTimer) clearInterval(pollTimer);
        if (deadlineTimer) clearTimeout(deadlineTimer);
        complete();
      };
      child.once('error', (error) => {
        finish(() => reject(error));
      });
      child.once('spawn', () => {
        if (settled) return;
        child.unref();
        logger(`Bridge update ${version} installed. Starting the replacement bridge.`);
        deadlineTimer = setTimeout(() => {
          finish(() => reject(new CliError(
            'COMMAND_FAILED',
            `Replacement bridge ${version} did not become ready within ${Math.round(readyTimeoutMs / 1_000)} seconds. The previous bridge keeps serving.`,
          )));
        }, readyTimeoutMs);
        deadlineTimer.unref?.();
        pollTimer = setInterval(() => {
          if (!existsSync(sentinelPath)) return;
          try {
            unlinkSync(sentinelPath);
          } catch { /* Best-effort cleanup of our own handshake file. */ }
          finish(() => resolve());
        }, 200);
        pollTimer.unref?.();
      });
    }),
  };
}
