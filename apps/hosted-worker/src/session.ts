import type { Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { constantTimeEquals, randomToken } from './crypto.ts';
import type { ConnectorMode, Env, SessionRecord } from './types.ts';

const COOKIE_NAME = 'dcat_session';
const SESSION_PREFIX = 'session:';
const DEFAULT_SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;

export function sessionTtl(env: Env): number {
  const configured = Number(env.SESSION_TTL_SECONDS ?? DEFAULT_SESSION_TTL_SECONDS);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_SESSION_TTL_SECONDS;
}

function sessionKey(id: string): string {
  return `${SESSION_PREFIX}${id}`;
}

/** Issued session ids are randomToken(32): 43 base64url chars. Anything else is garbage and must not cost a KV read. */
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export async function loadSession(env: Env, id: string): Promise<SessionRecord | null> {
  if (!SESSION_ID_PATTERN.test(id)) return null;
  const raw = await env.DCAT_SESSIONS.get(sessionKey(id), 'text');
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as SessionRecord;
    if (!parsed || typeof parsed.id !== 'string' || typeof parsed.csrf !== 'string' || !parsed.relay) return null;
    if (typeof parsed.expiresAt === 'number' && Date.now() >= parsed.expiresAt) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function setSessionCookie(context: Context, env: Env, id: string, maxAge = sessionTtl(env)): void {
  setCookie(context, COOKIE_NAME, id, {
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    path: '/',
    maxAge,
  });
}

/** Remaining life of the session, shared by KV, the cookie, and the Durable Object. */
function remainingTtl(env: Env, session: SessionRecord): number {
  const ttl = sessionTtl(env);
  session.expiresAt ??= Date.now() + ttl * 1000;
  return Math.max(1, Math.ceil((session.expiresAt - Date.now()) / 1000));
}

export async function persistSession(env: Env, session: SessionRecord): Promise<number> {
  const ttl = remainingTtl(env, session);
  // Cloudflare KV rejects expirationTtl below 60 s; near expiry the logical
  // expiresAt (enforced by loadSession) is what bounds the session, so the
  // KV entry may outlive it by up to a minute while the cookie keeps ttl.
  await env.DCAT_SESSIONS.put(sessionKey(session.id), JSON.stringify(session), {
    expirationTtl: Math.max(60, ttl),
  });
  return ttl;
}

/**
 * Session state uses one absolute deadline. Sliding only KV or only the cookie
 * leaves a bridge paired to a session the browser can no longer present, and
 * sliding both would leave the Durable Object's revoked-token deadline behind.
 */
export async function saveSession(context: Context, env: Env, session: SessionRecord): Promise<void> {
  const ttl = await persistSession(env, session);
  setSessionCookie(context, env, session.id, ttl);
}

/**
 * Re-read the stored record immediately before saving a mutation, so fields
 * owned by a concurrent route (mode vs pairing) survive instead of being
 * overwritten by a stale snapshot. KV has no CAS; this narrows, not closes,
 * the race.
 */
export async function reloadSession(env: Env, session: SessionRecord): Promise<SessionRecord> {
  return (await loadSession(env, session.id)) ?? session;
}

export function createSession(mode: ConnectorMode = 'live'): SessionRecord {
  return {
    id: randomToken(32),
    csrf: randomToken(32),
    mode,
    createdAt: Date.now(),
    relay: {
      agentToken: null,
      pairedAt: null,
      lastSeenAt: null,
      working: false,
      agentVersion: null,
      cli: { installed: false, version: null, error: null },
      compatibility: null,
      pairingCode: null,
      pairingExpiresAt: null,
      request: null,
    },
  };
}

/**
 * Reuse the browser's session when present; create and set one on the first visit.
 * Read-only routes pass `{ mint: false }`: an unauthenticated GET then reads an
 * ephemeral, never-persisted session instead of spending a KV write per hit — 
 * at the free tier's 1,000 writes/day, a burst of anonymous GETs would exhaust
 * the budget that pairing and mode saves depend on. The bootstrap route uses
 * {@link resolveBootstrapSession}, which hands out cookie+token with no KV
 * write at all; the pair materializes on the first mutating call that
 * presents the token (below).
 */
const CSRF_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export async function resolveSession(
  context: Context,
  env: Env,
  options: { mint?: boolean } = {},
): Promise<SessionRecord> {
  const id = getCookie(context, COOKIE_NAME);
  if (id) {
    const existing = await loadSession(env, id);
    if (existing) return existing;
    if (options.mint === false && SESSION_ID_PATTERN.test(id)) {
      // Lazy bootstrap: GET /api/session hands out cookie+token without a
      // KV write (see below). The first mutating call materializes that
      // exact pair, so anonymous bootstrap loops cost zero writes while a
      // real first action persists exactly one session.
      const headerToken = context.req.header('x-dcat-token');
      if (headerToken && CSRF_PATTERN.test(headerToken)) {
        const session = createSession();
        session.id = id;
        session.csrf = headerToken;
        await saveSession(context, env, session);
        return session;
      }
    }
  }
  const session = createSession();
  if (options.mint === false) return session;
  await saveSession(context, env, session);
  return session;
}

/**
 * Bootstrap for GET /api/session: return the persisted session when the
 * cookie resolves, otherwise hand out a fresh cookie+token pair WITHOUT
 * persisting it. Discarding the response (the anonymous-write-amplification
 * loop) therefore costs zero KV writes; the first mutating call presenting
 * the token materializes the pair in {@link resolveSession}.
 */
export async function resolveBootstrapSession(context: Context, env: Env): Promise<SessionRecord> {
  const id = getCookie(context, COOKIE_NAME);
  if (id) {
    const existing = await loadSession(env, id);
    if (existing) return existing;
  }
  const session = createSession();
  setSessionCookie(context, env, session.id);
  return session;
}

/** The browser contract sends the session token in `x-dcat-token`. */
export function hasValidCsrf(context: Context, session: SessionRecord): boolean {
  const token = context.req.header('x-dcat-token');
  return Boolean(token) && constantTimeEquals(token!, session.csrf);
}
