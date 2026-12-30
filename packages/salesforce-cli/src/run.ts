import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import type { Readable } from 'node:stream';
import { CliError } from './errors.ts';
import { redactSensitive } from './redact.ts';

interface ResolvedCliCommand {
  command: string;
  prefixArgs: readonly string[];
}

/**
 * Windows installs `sf` as a .cmd shim, which Node cannot spawn with shell:false.
 * Read that shim and run its Node entry point directly so the no-shell guarantee
 * is preserved. No credential files are read.
 */
export function resolveSfShim(shimPath: string, depth = 0): ResolvedCliCommand | null {
  if (depth > 3 || !existsSync(shimPath)) return null;
  let contents: string;
  try {
    contents = readFileSync(shimPath, 'utf8');
  } catch {
    // Deleted or unreadable between the exists check and the read (or not a
    // file at all): degrade to "unresolved" so the next call can retry.
    return null;
  }

  const expand = (value: string): string => resolve(
    value
      .replace(/%~dp0/g, `${dirname(shimPath)}${sep}`)
      .replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (token, name: string) =>
        process.env[name] ?? process.env[name.toUpperCase()] ?? token),
  );

  const delegated = /if exist "([^"]+)"\s*\(/i.exec(contents)?.[1]
    ?? /^\s*"([^"]+\.cmd)"[^\r\n]*%\*/im.exec(contents)?.[1];
  if (delegated) {
    // Salesforce shims redirect through %LOCALAPPDATA% and %~dp0; following
    // raw tokens would miss the user's updated CLI and find an older copy.
    const resolved = resolveSfShim(expand(delegated), depth + 1);
    if (resolved) return resolved;
  }

  const match = /"([^"]+node\.exe)"\s+--no-deprecation\s+"([^"]+run[^"]*)"/i.exec(contents);
  const nodeExe = match?.[1] ? expand(match[1]) : null;
  const rawRun = match?.[2] ? expand(match[2]) : null;
  if (!nodeExe || !rawRun || !existsSync(nodeExe)) return null;

  const runScript = [rawRun, `${rawRun}.js`].find((candidate) => existsSync(candidate));
  if (!runScript) return null;

  return { command: nodeExe, prefixArgs: ['--no-deprecation', runScript] };
}

let windowsResolution: ResolvedCliCommand | null | undefined;
let windowsResolutionPromise: Promise<ResolvedCliCommand | null> | undefined;

function resolveCliCommand(command: string): Promise<ResolvedCliCommand> {
  if (process.platform !== 'win32' || command !== 'sf') {
    return Promise.resolve({ command, prefixArgs: [] });
  }

  // Share one shim lookup across concurrent discovery calls.
  // A rejected resolution must not be cached forever: clear it so the next
  // call retries instead of failing every later command in this process.
  windowsResolutionPromise ??= (async () => {
    // Retry a failed lookup: the CLI may be installed after the first attempt.
    if (windowsResolution === undefined || windowsResolution === null) {
      const where = spawnSync('where.exe', ['sf'], {
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        // Bounded: a hung where.exe must not freeze the event loop (and
        // with it every timeout/abort) before any command timer starts.
        timeout: 10_000,
      });
      const found = (where.stdout ?? '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const shim = found.find((path) => path.toLowerCase().endsWith('.cmd')) ?? found[0];
      windowsResolution = shim ? resolveSfShim(shim) : null;
    }
    return windowsResolution;
  })().catch((error: unknown) => {
    windowsResolutionPromise = undefined;
    throw error;
  });

  return windowsResolutionPromise.then((resolved) => {
    // Allow a later call to retry if the CLI was not installed yet.
    if (!resolved) windowsResolutionPromise = undefined;
    return resolved ?? { command, prefixArgs: [] };
  });
}

/**
 * Salesforce CLI commands share auth/config state and a single org token cache.
 * Exclusive commands (the default: login, org list/display, everything that is
 * not a plain read) therefore still run one at a time. Read-only REST GETs may
 * opt into `shared` and run together up to {@link CLI_READ_CONCURRENCY}, but a
 * shared command never starts while an exclusive one is running or queued
 * ahead of it (strict FIFO, so exclusive work is never starved), and an
 * exclusive command waits for every in-flight shared command to finish.
 */
export const CLI_READ_CONCURRENCY = 3;

let cliReadConcurrency = CLI_READ_CONCURRENCY;

/** Current bound on concurrent shared reads; 1 means fully serial. */
export function getCliReadConcurrency(): number {
  return cliReadConcurrency;
}

/**
 * Fall back to serial reads for the rest of the process. Returns true only for
 * the call that actually flipped the switch, so callers warn exactly once.
 */
export function disableSharedCliReads(): boolean {
  if (cliReadConcurrency <= 1) return false;
  cliReadConcurrency = 1;
  return true;
}

/** Test-only reset: restore the default bound between scheduler tests. */
export function resetCliReadConcurrencyForTests(): void {
  cliReadConcurrency = CLI_READ_CONCURRENCY;
}

/**
 * Extra shared-read slots reserved for interactive reads (a person waiting on an
 * answer). Background discovery keeps the normal {@link CLI_READ_CONCURRENCY};
 * up to this many interactive reads may run on top of it, so a question
 * asked mid-discovery never waits for a background page slot to free up. There
 * is no burst once shared reads are disabled (fully serial mode).
 */
export const CLI_INTERACTIVE_BURST = 2;

/** Who is waiting on a command. Interactive reads are queued ahead of background reads. */
export type CliPriority = 'background' | 'interactive';

interface QueuedCommand {
  shared: boolean;
  interactive: boolean;
  operation: () => Promise<unknown>;
  resolve: (value: never) => void;
  reject: (error: unknown) => void;
  /** Detach the abort listener once the entry leaves the queue, so a shared signal does not collect one per read. */
  cleanup?: () => void;
}

const commandQueue: QueuedCommand[] = [];
let runningExclusive = false;
let runningShared = 0;
let runningInteractive = 0;

/** Whether the head shared read may start now, counting the interactive burst slot. */
function canStartShared(head: QueuedCommand): boolean {
  if (runningExclusive) return false;
  if (runningShared < cliReadConcurrency) return true;
  return head.interactive
    && cliReadConcurrency > 1
    && runningInteractive < CLI_INTERACTIVE_BURST
    && runningShared < cliReadConcurrency + CLI_INTERACTIVE_BURST;
}

function pumpCommandQueue(): void {
  while (commandQueue.length > 0) {
    const head = commandQueue[0]!;
    if (head.shared) {
      if (!canStartShared(head)) return;
      commandQueue.shift();
      head.cleanup?.();
      runningShared += 1;
      if (head.interactive) runningInteractive += 1;
      void runQueuedCommand(head, true);
    } else {
      if (runningExclusive || runningShared > 0) return;
      commandQueue.shift();
      head.cleanup?.();
      runningExclusive = true;
      void runQueuedCommand(head, false);
    }
  }
}

async function runQueuedCommand(entry: QueuedCommand, shared: boolean): Promise<void> {
  try {
    entry.resolve(await entry.operation() as never);
  } catch (error) {
    entry.reject(error);
  } finally {
    if (shared) {
      runningShared -= 1;
      if (entry.interactive) runningInteractive -= 1;
    } else {
      runningExclusive = false;
    }
    pumpCommandQueue();
  }
}

/**
 * Interactive entries go right after the last queued exclusive or interactive
 * entry: they jump queued background reads, but never a queued exclusive
 * command (so exclusive work is still never starved) and never each other.
 */
function insertionIndex(interactive: boolean): number {
  if (!interactive) return commandQueue.length;
  for (let index = commandQueue.length - 1; index >= 0; index -= 1) {
    const entry = commandQueue[index]!;
    if (!entry.shared || entry.interactive) return index + 1;
  }
  return 0;
}

function enqueueCommand<T>(
  operation: () => Promise<T>,
  shared = false,
  priority: CliPriority = 'background',
  signal?: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const entry: QueuedCommand = {
      shared,
      interactive: priority === 'interactive',
      operation: operation as () => Promise<unknown>,
      resolve: resolve as (value: never) => void,
      reject,
    };
    commandQueue.splice(insertionIndex(entry.interactive), 0, entry);
    // A caller that gives up before its turn leaves the queue instead of
    // holding a place (or blocking shared reads behind a queued exclusive).
    if (signal) {
      const onAbort = () => {
        const index = commandQueue.indexOf(entry);
        if (index === -1) return;
        commandQueue.splice(index, 1);
        reject(cancelledRunError());
        pumpCommandQueue();
      };
      entry.cleanup = () => signal.removeEventListener('abort', onAbort);
      signal.addEventListener('abort', onAbort, { once: true });
    }
    pumpCommandQueue();
  });
}

export interface ProcessRunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

export interface RunOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** Keep hidden by default; login uses false so the CLI can open a browser on Windows. */
  windowsHide?: boolean;
  /** Cancels an in-flight CLI process when a discovery session is stopped. */
  signal?: AbortSignal;
  /** How long to wait for `close` after a kill before unwedging the queue. */
  closeGraceMs?: number;
  /**
   * Serialize with other CLI calls by default. Only the web-login race opts
   * out: its org-list probe must run while the browser login command is open.
   */
  queue?: boolean;
  /**
   * Run alongside other shared read-only calls (up to CLI_READ_CONCURRENCY).
   * Only the adapter's GET-only `restGet` may opt in, after a per-alias warm-up;
   * login/org/write paths must never set this.
   */
  shared?: boolean;
  /**
   * Who is waiting. `interactive` reads (a question being answered right now)
   * are queued ahead of background discovery reads and may use one extra
   * shared slot. Defaults to `background`.
   */
  priority?: CliPriority;
  /**
   * Called when the command leaves the queue and is about to spawn. Lets a
   * caller measure how long it waited in line, apart from how long the CLI took.
   */
  onStart?: () => void;
}

export interface ProcessRunner {
  run(args: readonly string[], options?: RunOptions): Promise<ProcessRunResult>;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_CLOSE_GRACE_MS = 1_500;
const DEFAULT_MAX_OUTPUT_BYTES = 2_000_000;

function cancelledRunError(): CliError {
  return new CliError('TIMEOUT', 'Salesforce CLI command was cancelled.');
}

/**
 * Runs a fixed Salesforce CLI argument list without a shell. Raw output is
 * redacted here so no caller can accidentally expose a token-bearing string.
 */
export class NodeProcessRunner implements ProcessRunner {
  constructor(
    private readonly command = 'sf',
    private readonly spawnFn: typeof spawn = spawn,
    private readonly resolver: (command: string) => Promise<ResolvedCliCommand> = resolveCliCommand,
  ) {}

  async run(args: readonly string[], options: RunOptions = {}): Promise<ProcessRunResult> {
    if (options.queue === false) return this.runCommand(args, options);

    const signal = options.signal;
    if (signal?.aborted) throw cancelledRunError();

    let rejectAbort: (error: unknown) => void = () => undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      rejectAbort = reject;
    });
    const onAbort = () => rejectAbort(cancelledRunError());
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      // Abort rejects immediately, but the queued operation still checks the
      // signal before spawning so a cancelled caller never starts a CLI process.
      const queued = enqueueCommand(async () => {
        if (signal?.aborted) throw cancelledRunError();
        options.onStart?.();
        return this.runCommand(args, options);
      }, options.shared === true, options.priority ?? 'background', signal);
      return await Promise.race([queued, aborted]);
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  private async runCommand(args: readonly string[], options: RunOptions): Promise<ProcessRunResult> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const windowsHide = options.windowsHide ?? true;
    const resolved = await this.resolver(this.command);

    return new Promise<ProcessRunResult>((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = this.spawnFn(resolved.command, [...resolved.prefixArgs, ...args], {
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide,
          env: {
            ...process.env,
            SF_DISABLE_AUTOUPDATE: '1',
            SF_SKIP_NEW_VERSION_CHECK: '1',
            SF_DISABLE_TELEMETRY: 'true',
          },
        });
      } catch (error) {
        reject(new CliError('CLI_NOT_FOUND', 'Could not start the Salesforce CLI.', { cause: error }));
        return;
      }

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdout = '';
      let stderr = '';
      let totalBytes = 0;
      let timedOut = false;
      let aborted = false;
      let limitExceeded = false;
      let settled = false;
      let forceTimer: ReturnType<typeof setTimeout> | undefined;
      let killTimer: ReturnType<typeof setTimeout> | undefined;

      const errorFor = (kind: 'timeout' | 'abort' | 'limit'): CliError => {
        if (kind === 'abort') return new CliError('TIMEOUT', 'Salesforce CLI command was cancelled.');
        if (kind === 'limit') {
          return new CliError('OUTPUT_LIMIT', 'Salesforce CLI output exceeded the safe size limit.');
        }
        return new CliError('TIMEOUT', `Salesforce CLI command timed out after ${timeoutMs} ms.`);
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killAndForceSettle('timeout');
      }, timeoutMs);

      const onAbort = () => {
        aborted = true;
        killAndForceSettle('abort');
      };

      const finish = (complete: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (forceTimer) clearTimeout(forceTimer);
        if (killTimer) clearTimeout(killTimer);
        options.signal?.removeEventListener('abort', onAbort);
        stdout = Buffer.concat(stdoutChunks).toString('utf8');
        stderr = Buffer.concat(stderrChunks).toString('utf8');
        complete();
      };

      // A killed CLI can leave a grandchild holding stdio open, so `close` may
      // never arrive. Settle after a short grace period or the global command
      // queue would wedge and block every later discovery call.
      function killAndForceSettle(kind: 'timeout' | 'abort' | 'limit'): void {
        child.kill();
        child.stdout?.destroy();
        child.stderr?.destroy();
        // Escalate past SIGTERM: a wedged CLI may ignore it, and an orphan
        // holding stdio/auth state must not outlive the settled promise.
        if (!killTimer) {
          const grace = options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS;
          killTimer = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch { /* Already gone. */ }
          }, Math.max(1, Math.floor(grace / 2)));
        }
        if (!forceTimer) {
          forceTimer = setTimeout(
            () => finish(() => reject(errorFor(kind))),
            options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS,
          );
        }
      }

      if (options.signal?.aborted) onAbort();
      else options.signal?.addEventListener('abort', onAbort, { once: true });

      const collect = (stream: Readable | null, kind: 'stdout' | 'stderr'): void => {
        stream?.on('data', (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes > maxOutputBytes) {
            limitExceeded = true;
            killAndForceSettle('limit');
            return;
          }
          // Decode once after close: a stream chunk can split a UTF-8 code point.
          if (kind === 'stdout') stdoutChunks.push(chunk);
          else stderrChunks.push(chunk);
        });
      };

      collect(child.stdout, 'stdout');
      collect(child.stderr, 'stderr');

      child.on('error', (error: NodeJS.ErrnoException) => {
        // A cached Windows shim resolution whose node/run-script vanished
        // (CLI upgraded in place) must re-resolve on the next call instead
        // of failing every command until the bridge restarts.
        if (error.code === 'ENOENT' && process.platform === 'win32' && this.command === 'sf') {
          windowsResolution = undefined;
          windowsResolutionPromise = undefined;
        }
        finish(() =>
          reject(
            new CliError(
              error.code === 'ENOENT' ? 'CLI_NOT_FOUND' : 'COMMAND_FAILED',
              'Could not run the Salesforce CLI.',
              { cause: error },
            ),
          ),
        );
      });

      child.on('close', (exitCode) => {
        finish(() => {
          if (aborted) {
            reject(new CliError('TIMEOUT', 'Salesforce CLI command was cancelled.'));
          } else if (timedOut) {
            reject(new CliError('TIMEOUT', `Salesforce CLI command timed out after ${timeoutMs} ms.`));
          } else if (limitExceeded) {
            reject(new CliError('OUTPUT_LIMIT', 'Salesforce CLI output exceeded the safe size limit.'));
          } else {
            resolve({
              stdout: redactSensitive(stdout),
              stderr: redactSensitive(stderr),
              exitCode,
            });
          }
        });
      });
    });
  }
}
