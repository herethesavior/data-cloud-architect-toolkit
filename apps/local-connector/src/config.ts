import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type ConnectorMode = 'live' | 'demo';

export interface ConnectorConfig {
  host: '127.0.0.1';
  port: number;
  mode: ConnectorMode;
  serveStatic: boolean;
  sessionToken: string;
  webDist: string;
  version: string;
  /** Bridge-local setting path. Hosted KV never stores API-version preferences. */
  compatibilityPath: string;
}

/**
 * The connector reports its version to Settings diagnostics. Read it from the
 * owning package (the packaged app or the repository root) instead of a
 * hardcoded constant that silently freezes at release time; the launcher can
 * still override it with DCAT_VERSION.
 */
function packageVersionNearModule(): string | null {
  const candidates = ['../package.json', '../../../package.json'];
  const read = (candidate: string): { name?: unknown; version?: unknown } | null => {
    try {
      return JSON.parse(readFileSync(fileURLToPath(new URL(candidate, import.meta.url)), 'utf8')) as {
        name?: unknown;
        version?: unknown;
      };
    } catch {
      return null; // Try the next layout (source checkout vs packaged bundle).
    }
  };
  // Prefer the owning app package; fall back to any neighbouring package
  // (the workspace connector package in a source checkout) over a constant.
  let fallback: string | null = null;
  for (const candidate of candidates) {
    const parsed = read(candidate);
    if (!parsed || typeof parsed.version !== 'string') continue;
    if (parsed.name === '@dcat-toolkit/dcat' || parsed.name === 'dcat') return parsed.version;
    fallback ??= parsed.version;
  }
  return fallback;
}

function parsePort(value: string | undefined): number {
  const parsed = Number(value ?? '3847');
  return Number.isInteger(parsed) && parsed >= 1024 && parsed <= 65535 ? parsed : 3847;
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv.slice(2),
): ConnectorConfig {
  const port = parsePort(env.DCAT_PORT);
  return {
    host: '127.0.0.1',
    port,
    mode: env.DCAT_DEMO === 'true' ? 'demo' : 'live',
    serveStatic: argv.includes('--serve-static'),
    sessionToken: randomBytes(32).toString('hex'),
    webDist: env.DCAT_WEB_DIST ? resolve(env.DCAT_WEB_DIST) : fileURLToPath(new URL('../../web/dist-local/', import.meta.url)),
    version: env.DCAT_VERSION?.trim() || packageVersionNearModule() || '0.1.0',
    compatibilityPath: env.DCAT_API_COMPATIBILITY_PATH || join(homedir(), '.dcat', 'api-compatibility.json'),
  };
}
