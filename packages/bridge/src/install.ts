import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, posix, resolve, sep, win32 } from 'node:path';
import type { CliStatus } from '@dcat/core';
import { CliError, parseCliVersion, redactSensitive, resolveSfShim, safeErrorMessage } from '@dcat/salesforce-cli';

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface CommandRunner {
  run(command: string, args: readonly string[], env: NodeJS.ProcessEnv, timeoutMs?: number, signal?: AbortSignal): Promise<CommandResult>;
}

interface ResolvedCommand {
  command: string;
  args: string[];
}

/**
 * Resolve an `npm.cmd` shim to its Node entry point. Modern Node refuses to
 * spawn `.cmd` files with `shell: false` (EINVAL), so the PATH fallback must
 * run `node.exe .../npm-cli.js` directly, exactly like the `sf` shim.
 */
export function resolveNpmShim(shimPath: string): ResolvedCommand | null {
  let contents: string;
  try {
    contents = readFileSync(shimPath, 'utf8');
  } catch {
    return null;
  }
  const expand = (value: string): string => resolve(
    value
      .replace(/%~dp0/g, `${dirname(shimPath)}${sep}`)
      .replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (token, name: string) =>
        process.env[name] ?? process.env[name.toUpperCase()] ?? token),
  );
  const match = /"([^"]+node(?:\.exe)?)"\s+"([^"]*npm-cli\.js)"/i.exec(contents);
  if (!match) return null;
  const nodeExe = expand(match[1]!);
  const npmCli = expand(match[2]!);
  if (!existsSync(nodeExe) || !existsSync(npmCli)) return null;
  return { command: nodeExe, args: [npmCli] };
}

function shimFromWhere(name: string, env: NodeJS.ProcessEnv): string | null {
  const where = spawnSync('where.exe', [name], {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    env,
    // Bounded: a hung where.exe must not freeze the event loop before any
    // caller timeout has a chance to fire.
    timeout: 10_000,
  });
  const found = (where.stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return found.find((path) => path.toLowerCase().endsWith('.cmd')) ?? found[0] ?? null;
}

/** Windows installs `sf`/`npm` as .cmd shims; run their Node entry points with shell: false. */
export function resolveInstalledCommand(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): ResolvedCommand {
  if (process.platform !== 'win32' || (command !== 'sf' && command !== 'npm.cmd')) {
    return { command, args: [...args] };
  }

  const shim = shimFromWhere(command === 'sf' ? 'sf' : 'npm', env);
  const resolved = shim
    ? (command === 'sf' ? resolveSfShim(shim) : resolveNpmShim(shim))
    : null;
  if (!resolved) return { command, args: [...args] };
  const prefixArgs = 'prefixArgs' in resolved ? resolved.prefixArgs : resolved.args;
  return { command: resolved.command, args: [...prefixArgs, ...args] };
}

const DEFAULT_COMMAND_TIMEOUT_MS = 10 * 60_000;
const MAX_CAPTURED_OUTPUT_BYTES = 2 * 1024 * 1024;

function appendOutput(current: string, chunk: Buffer): string {
  if (current.length >= MAX_CAPTURED_OUTPUT_BYTES) return current;
  return (current + chunk.toString('utf8')).slice(0, MAX_CAPTURED_OUTPUT_BYTES);
}

/** How long a timed-out/aborted installer child gets to close before the caller proceeds. */
const KILL_GRACE_MS = 1_500;

/** Spawn fixed argument arrays without a shell; a hung installer must not strand the bridge. */
export function createNodeCommandRunner(
  timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  spawnFn: typeof spawn = spawn,
): CommandRunner {
  return {
    run(command, args, env, perCallTimeoutMs, signal) {
      const effectiveTimeoutMs = perCallTimeoutMs ?? timeoutMs;
      return new Promise<CommandResult>((resolveResult, rejectResult) => {
        if (signal?.aborted) {
          rejectResult(new CliError('COMMAND_FAILED', 'Installer command was cancelled.'));
          return;
        }
        const resolved = resolveInstalledCommand(command, args, env);
        let child: ChildProcess;
        try {
          child = spawnFn(resolved.command, resolved.args, {
            env,
            shell: false,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
        } catch (error) {
          rejectResult(new CliError('CLI_NOT_FOUND', 'Could not start the installer command.', { cause: error }));
          return;
        }

        let stdout = '';
        let stderr = '';
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let killTimer: ReturnType<typeof setTimeout> | undefined;
        let forceTimer: ReturnType<typeof setTimeout> | undefined;
        const finish = (result: CommandResult | CliError, failed: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          clearTimeout(killTimer);
          clearTimeout(forceTimer);
          signal?.removeEventListener('abort', onAbort);
          if (failed) rejectResult(result as CliError);
          else resolveResult(result as CommandResult);
        };

        // Kill the child and destroy its stdio so a grandchild holding the
        // pipes cannot keep this process (or the caller's next step) hostage;
        // settle after a short grace if `close` never arrives. Once a kill is
        // initiated, a prompt `close` still rejects with the kill reason: a
        // SIGTERM-obedient child must not masquerade as a normal result.
        let pendingFailure: CliError | null = null;
        const killAndSettle = (error: CliError) => {
          pendingFailure ??= error;
          try {
            child.kill();
          } catch { /* Already gone. */ }
          child.stdout?.destroy?.();
          child.stderr?.destroy?.();
          if (!killTimer) {
            killTimer = setTimeout(() => {
              try {
                child.kill('SIGKILL');
              } catch { /* Already gone. */ }
            }, Math.max(1, Math.floor(KILL_GRACE_MS / 2)));
            killTimer.unref?.();
          }
          if (!forceTimer) {
            forceTimer = setTimeout(() => finish(pendingFailure!, true), KILL_GRACE_MS);
            forceTimer.unref?.();
          }
        };
        const onAbort = () => killAndSettle(new CliError('COMMAND_FAILED', 'Installer command was cancelled.'));
        signal?.addEventListener('abort', onAbort, { once: true });

        timer = setTimeout(() => {
          const duration = effectiveTimeoutMs >= 60_000
            ? `${Math.round(effectiveTimeoutMs / 60_000)} minutes`
            : `${Math.round(effectiveTimeoutMs / 1_000)} seconds`;
          killAndSettle(new CliError('COMMAND_FAILED', `${command} did not finish within ${duration}.`));
        }, effectiveTimeoutMs);

        child.stdout?.on('data', (chunk: Buffer) => { stdout = appendOutput(stdout, chunk); });
        child.stderr?.on('data', (chunk: Buffer) => { stderr = appendOutput(stderr, chunk); });
        child.on('error', (error) => {
          // A kill already in flight owns the outcome and its timers: a late
          // error event must neither reclassify a timeout/cancel as
          // CLI_NOT_FOUND nor settle early (finish clears the SIGKILL/force
          // timers, orphaning a child that ignored SIGTERM). The pending
          // close/force path settles with the kill reason instead.
          if (pendingFailure) return;
          finish(new CliError('CLI_NOT_FOUND', 'Could not run the installer command.', { cause: error }), true);
        });
        child.on('close', (exitCode) => {
          if (pendingFailure) {
            finish(pendingFailure, true);
            return;
          }
          finish({
            stdout: redactSensitive(stdout),
            stderr: redactSensitive(stderr),
            exitCode: exitCode ?? 1,
          }, false);
        });
      });
    },
  };
}

export const nodeCommandRunner = createNodeCommandRunner();

export interface NpmInvocation {
  command: string;
  args: string[];
}

function bundledNpmCli(): string | null {
  const nodeDir = dirname(process.execPath);
  return [
    resolve(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    resolve(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ].find((candidate) => existsSync(candidate)) ?? null;
}

/** Prefer the npm that launched npx, then npm bundled with Node, before a PATH lookup. */
export function npmInvocation(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): NpmInvocation {
  const execPath = env.npm_execpath ?? bundledNpmCli();
  if (execPath) return { command: process.execPath, args: [execPath] };
  if (platform === 'win32') {
    // A bare `npm.cmd` cannot be spawned with shell: false on modern Node;
    // resolve the shim to its Node entry point before falling back to it.
    const shim = shimFromWhere('npm', env);
    const resolved = shim ? resolveNpmShim(shim) : null;
    if (resolved) return { command: resolved.command, args: resolved.args };
    return { command: 'npm.cmd', args: [] };
  }
  return { command: 'npm', args: [] };
}

export function prependGlobalBinToPath(
  env: NodeJS.ProcessEnv,
  prefix: string,
  platform: NodeJS.Platform = process.platform,
): void {
  const trimmed = prefix.trim();
  if (!trimmed) return;
  const candidates = platform === 'win32'
    ? [trimmed, win32.join(trimmed, 'node_modules', '.bin')]
    : [posix.join(trimmed, 'bin'), trimmed];
  const current = env.PATH ?? env.Path ?? '';
  const next = [...candidates, current].filter(Boolean).join(platform === 'win32' ? win32.delimiter : posix.delimiter);
  env.PATH = next;
  if (platform === 'win32') env.Path = next;
}

export interface EnsureCliOptions {
  env?: NodeJS.ProcessEnv;
  runner?: CommandRunner;
  logger?: (message: string) => void;
  platform?: NodeJS.Platform;
  skipInstall?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** Install Salesforce CLI when missing, then make `sf` available to the bridge process. */
export async function ensureSalesforceCli(options: EnsureCliOptions = {}): Promise<CliStatus> {
  const env = options.env ?? process.env;
  const runner = options.runner ?? createNodeCommandRunner(options.timeoutMs);
  const logger = options.logger ?? (() => {});
  const platform = options.platform ?? process.platform;
  const skipInstall = options.skipInstall ?? env.DCAT_SKIP_CLI_INSTALL === '1';

  // Probes are bounded at 30s: a hung `sf --version` must fall through to
  // the install path promptly, not burn the whole install deadline (and
  // with it the pairing code's lifetime).
  const PROBE_TIMEOUT_MS = 30_000;
  const check = async (): Promise<string> => {
    const result = await runner.run('sf', ['--version'], env, PROBE_TIMEOUT_MS, options.signal);
    if (result.exitCode !== 0) {
      throw new Error(result.stderr.trim() || result.stdout.trim() || 'Salesforce CLI check failed.');
    }
    return parseCliVersion(result.stdout) ?? 'unknown';
  };

  try {
    const version = await check();
    return { installed: true, version, error: null };
  } catch (error) {
    if (skipInstall) {
      throw new CliError('CLI_NOT_FOUND', `Salesforce CLI is required: ${safeErrorMessage(error)}`);
    }
  }

  logger('Salesforce CLI was not detected. Installing @salesforce/cli globally.');
  const npm = npmInvocation(env, platform);
  const install = await runner.run(npm.command, [...npm.args, 'install', '-g', '@salesforce/cli'], env, undefined, options.signal);
  if (install.exitCode !== 0) {
    const detail = safeErrorMessage(new Error(install.stderr.trim() || install.stdout.trim() || 'npm install failed.'));
    throw new CliError('COMMAND_FAILED', `Could not install Salesforce CLI: ${detail}`);
  }

  const prefix = await runner.run(npm.command, [...npm.args, 'config', 'get', 'prefix'], env, PROBE_TIMEOUT_MS, options.signal);
  if (prefix.exitCode === 0) prependGlobalBinToPath(env, prefix.stdout, platform);

  try {
    const version = await check();
    logger(`Salesforce CLI ${version} is ready.`);
    return { installed: true, version, error: null };
  } catch (error) {
    throw new CliError('COMMAND_FAILED', `Salesforce CLI was installed but is not on PATH: ${safeErrorMessage(error)}`);
  }
}
