import { Hono } from 'hono';
import { apiRoutes } from './routes/api.ts';
import { relayRoutes } from './relay.ts';
import type { Env } from './types.ts';

const app = new Hono<{ Bindings: Env }>();

/**
 * Same-origin only: the app is one bundle plus same-origin API polling, and
 * the pre-paint theme init is an external same-origin script (no inline
 * hashes to keep in sync across build environments). Inline style
 * attributes (React Flow transforms) require 'unsafe-inline' for styles.
 */
export const CONTENT_SECURITY_POLICY = [
  // blob: covers same-origin export downloads (blob:) across browsers;
  // blob URLs can only be minted by script already running in this origin.
  "default-src 'self' blob:",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "object-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "manifest-src 'self'",
  "worker-src 'none'",
].join('; ');

app.use('*', async (context, next) => {
  await next();
  context.header('X-Content-Type-Options', 'nosniff');
  context.header('Referrer-Policy', 'no-referrer');
  context.header('X-Frame-Options', 'DENY');
  context.header('Content-Security-Policy', CONTENT_SECURITY_POLICY);
  if (context.req.path.startsWith('/api/')) context.header('Cache-Control', 'no-store');
});

app.route('/', apiRoutes());
app.route('/', relayRoutes());

app.notFound((context) => context.json(
  { error: { code: 'NOT_FOUND', message: 'Unknown API route.' } },
  404,
));

export default app;
