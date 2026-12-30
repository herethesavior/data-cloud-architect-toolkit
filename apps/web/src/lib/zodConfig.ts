import { config } from 'zod';

/**
 * Must load before anything that builds a zod schema (so it is the first import of the app).
 *
 * Zod normally probes whether the browser allows `new Function` so it can compile faster parsers. Under
 * the strict content security policy the local app is served with (no `unsafe-eval`), that probe is
 * refused and reported as a violation on every page load, even though zod would carry on without it.
 * The browser never parses data with these schemas (the connector does), so nothing is slower: this just
 * stops the probe and keeps the policy free of violations.
 */
config({ jitless: true });
