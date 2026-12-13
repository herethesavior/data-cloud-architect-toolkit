import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { CliError, safeErrorMessage } from '@dcat/salesforce-cli';
import { runBridge } from '../../../apps/local-connector/src/bridge.ts';
import { createBridgeLogger, resolveBridgeColor, resolveBridgeLogLevel } from '../../../apps/local-connector/src/bridge-logging.ts';
import { loadConfig } from '../../../apps/local-connector/src/config.ts';
import { createAppState } from '../../../apps/local-connector/src/state.ts';
import { normalizeRelayUrl, parseStoredBridge, validatePairingCode, type StoredBridge } from './config.ts';
import { ensureSalesforceCli } from './install.ts';
import { prepareBridgeUpdate } from './update.ts';
import { BRIDGE_VERSION } from './version.ts';

const HELP = `DCAT Bridge

  npx -y @dcat-toolkit/bridge@latest setup --relay <site-url> --code <pairing-code>
  npx -y @dcat-toolkit/bridge@latest start

setup installs Salesforce CLI when needed, pairs this browser session, and starts the bridge.
start reconnects with the saved pairing. DCAT never asks for Salesforce credentials.
An update requested by the paired site installs the latest release and restarts the bridge automatically.

Options:
  --verbose       Log relay polls and progress checks (same as DCAT_BRIDGE_LOG_LEVEL=debug).
  --quiet         Log warnings and errors only (same as DCAT_BRIDGE_LOG_LEVEL=quiet).
  --color         Colorize log lines even when piped (same as FORCE_COLOR=1).
  --no-color      Never colorize log lines (same as NO_COLOR=1).

Every log line has a timestamp, level, source, and short context fields:
2026-11-27T12:00:00.000Z INFO  bridge    cli.status finished request=task-1 duration=42ms
In an interactive terminal the timestamp and context labels are dimmed and the level is colored (green INFO, yellow WARN, red ERROR); piped or redirected output stays plain text.
Normal output stays bounded during long runs; repeated failures are summarized.`;

const configPath = join(homedir(), '.dcat', 'bridge.json');
const lockPath = join(homedir(), '.dcat', 'bridge.lock');

const BRIDGE_ALREADY_RUNNING = () => `Another DCAT bridge is already running on this computer. Stop it before starting a new one. If no bridge is running, delete ${lockPath} and retry.`;

function handoffPredecessorPid(): number | null {
  const sentinel = process.env.DCAT_BRIDGE_READY_SENTINEL ?? '';
  if (!basename(sentinel).startsWith('.update-ready-')) return null;
  const pid = Number.parseInt(process.env.DCAT_BRIDGE_HANDOFF_FROM ?? '', 10);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

/**
 * One bridge process per machine: two agents sharing one token would split
 * relay tasks across processes whose discovery sessions live only in memory,
 * so inventory polls would keep failing with expired sessions.
 */
async function acquireBridgeLock(): Promise<() => Promise<void>> {
  await mkdir(join(homedir(), '.dcat'), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      await writeFile(lockPath, String(process.pid), { encoding: 'utf8', flag: 'wx' });
      // Verify the path still names THIS process before running. A starter
      // suspended between wx-create and pid-write can be unlinked as stale
      // by a second starter and resume writing into the unlinked inode;
      // without this check both would proceed (on POSIX the late writer's
      // pid never reaches the path, so only the verifier can catch it).
      let verified = false;
      for (let check = 0; check < 10 && !verified; check += 1) {
        try {
          verified = (await readFile(lockPath, 'utf8')).trim() === String(process.pid);
        } catch { /* Path momentarily replaced; keep checking briefly. */ }
        if (!verified) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      if (!verified) {
        throw new CliError('COMMAND_FAILED', BRIDGE_ALREADY_RUNNING());
      }
      return async () => {
        try {
          const holder = await readFile(lockPath, 'utf8');
          if (holder.trim() === String(process.pid)) await unlink(lockPath);
        } catch { /* Already gone or replaced; never delete another process's lock. */ }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
    }
    let holderText: string;
    try {
      holderText = await readFile(lockPath, 'utf8');
    } catch {
      // Holder released it meanwhile; retry the create.
      continue;
    }
    // A concurrent starter creates the file before its pid lands in it. An
    // empty read in that window is a live starter, not a stale lock: give
    // the writer a moment to land its pid. A starter killed inside the
    // open->write window instead leaves an empty file forever — after a
    // generous wait it is indistinguishable from abandoned, so fall through
    // to the stale-holder unlink below (re-read confirmed) rather than
    // bricking every later start until manual deletion.
    for (let wait = 0; holderText.trim() === '' && wait < 20; wait += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      try {
        holderText = await readFile(lockPath, 'utf8');
      } catch {
        break;
      }
    }
    const holderPid = Number.parseInt(holderText, 10);
    // Update handoff: the spawning predecessor names itself via
    // DCAT_BRIDGE_HANDOFF_FROM (only honored alongside its own ready
    // sentinel). Stealing from exactly that pid is what lets the
    // replacement start while the old bridge is still alive waiting for
    // the sentinel; any other live holder still refuses startup.
    const handoffFrom = handoffPredecessorPid();
    if (handoffFrom !== null && holderPid === handoffFrom) {
      await unlink(lockPath).catch(() => undefined);
      continue;
    }
    if (Number.isInteger(holderPid) && holderPid !== process.pid && pidAlive(holderPid)) {
      throw new CliError('COMMAND_FAILED', BRIDGE_ALREADY_RUNNING());
    }
    // Stale holder: re-read immediately before unlinking so a lock another
    // starter reclaimed in the meantime (its pid now in the file) is never
    // deleted out from under its new owner.
    try {
      if (await readFile(lockPath, 'utf8') !== holderText) continue;
    } catch {
      continue;
    }
    await unlink(lockPath).catch(() => undefined);
  }
  throw new CliError('COMMAND_FAILED', BRIDGE_ALREADY_RUNNING());
}

async function withBridgeLock<T>(run: () => Promise<T>): Promise<T> {
  const release = await acquireBridgeLock();
  try {
    return await run();
  } finally {
    await release();
  }
}

function argValue(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

async function readStored(): Promise<StoredBridge> {
  let raw: string;
  try {
    raw = await readFile(configPath, 'utf8');
  } catch {
    throw new CliError('INVALID_ARGUMENT', 'No saved bridge pairing. Run setup with the code shown in the site.');
  }
  try {
    return parseStoredBridge(JSON.parse(raw) as unknown);
  } catch (error) {
    throw new CliError('INVALID_ARGUMENT', safeErrorMessage(error));
  }
}

async function saveStored(value: StoredBridge): Promise<void> {
  const dir = join(homedir(), '.dcat');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // Write-then-rename: truncating bridge.json in place would destroy the
  // only copy of a consumed pairing if the process dies mid-write.
  const tempPath = `${configPath}.tmp-${process.pid}`;
  await writeFile(tempPath, JSON.stringify(value, null, 2), { mode: 0o600 });
  await rename(tempPath, configPath);
  // writeFile's mode only applies to new files; tighten an existing file too.
  // On POSIX a chmod failure must surface instead of silently leaving the
  // token file world-readable; Windows ACLs make the mode a no-op there.
  if (process.platform !== 'win32') {
    await chmod(configPath, 0o600);
  }
}

export async function main(argv: readonly string[] = process.argv.slice(2), signal?: AbortSignal): Promise<void> {
  const command = argv[0] ?? 'start';
  const logLevel = resolveBridgeLogLevel(argv, process.env);
  const color = resolveBridgeColor(argv, process.env, process.stdout);
  const sink = (line: string) => console.log(line);
  const bridgeLogger = createBridgeLogger(sink, logLevel, 'bridge', undefined, { color });
  const installerLogger = createBridgeLogger(sink, logLevel, 'installer', undefined, { color });
  const updaterLogger = createBridgeLogger(sink, logLevel, 'updater', undefined, { color });

  if (command === '--help' || command === '-h' || command === 'help') {
    console.log(HELP);
    return;
  }

  const config = { ...loadConfig(process.env, argv), mode: 'live' as const, version: BRIDGE_VERSION };
  const logArgs = argv.filter((arg) => arg === '--verbose' || arg === '--quiet'
    || arg === '--color' || arg === '--no-color' || arg.startsWith('--color='));
  const onUpdate = async () => {
    const update = await prepareBridgeUpdate({ logger: updaterLogger.info, env: process.env, logArgs, signal });
    return {
      result: { updated: true, restarting: true, version: update.version, message: `Bridge ${update.version} installed and restarting.` },
      complete: update.complete,
    };
  };
  const state = createAppState(config);

  if (command === 'setup') {
    const relay = argValue(argv, '--relay') ?? process.env.DCAT_RELAY_URL;
    const code = argValue(argv, '--code') ?? process.env.DCAT_PAIRING_CODE;
    if (!relay || !code) {
      throw new CliError('INVALID_ARGUMENT', 'Usage: @dcat-toolkit/bridge setup --relay <site-url> --code <pairing-code>');
    }
    const relayUrl = normalizeRelayUrl(relay);
    const pairingCode = validatePairingCode(code);
    await withBridgeLock(async () => {
      bridgeLogger.info('pairing with the site', { relay: relayUrl });
      await runBridge({
        relayUrl,
        code: pairingCode,
        state,
        signal,
        logger: sink,
        logLevel,
        color,
        // Redeem the one-time pairing code (and persist the token) BEFORE
        // the potentially slow first-time Salesforce CLI install: inside
        // runBridge, onPaired runs right after pairing and before the loop.
        // If the install then fails, `start` reconnects with the saved
        // pairing instead of losing the code to expiry mid-install.
        onPaired: async (token) => {
          await saveStored({ relayUrl, token, version: config.version });
          try {
            state.cliStatus = await ensureSalesforceCli({ logger: installerLogger.info, signal });
          } catch (error) {
            // The pairing is already redeemed and persisted above: say so,
            // because re-running setup with the same code will now fail.
            bridgeLogger.error('pairing saved, but Salesforce CLI could not be installed. Run `npx -y @dcat-toolkit/bridge@latest start` again to retry the install.');
            throw error;
          }
        },
        onUpdate,
      });
    });
    return;
  }

  if (command !== 'start') {
    throw new CliError('INVALID_ARGUMENT', `Unknown command "${command}". Run @dcat-toolkit/bridge --help.`);
  }

  await withBridgeLock(async () => {
    const stored = await readStored();
    state.cliStatus = await ensureSalesforceCli({ logger: installerLogger.info, signal });
    bridgeLogger.info('reconnecting with saved pairing', { relay: stored.relayUrl });
    await runBridge({
      relayUrl: stored.relayUrl,
      token: stored.token,
      state,
      signal,
      logger: sink,
      logLevel,
      color,
      onUpdate,
    });
  });
}
