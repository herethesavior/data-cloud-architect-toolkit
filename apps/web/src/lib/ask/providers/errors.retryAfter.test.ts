// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { mapProviderError } from './errors.ts';

const limited = (headers: unknown) => mapProviderError({ status: 429, headers }, null, 'm');

describe('a rate limit says how long to wait, when the provider says', () => {
  it('reads Retry-After from a plain object or a Headers object', () => {
    expect(limited({ 'retry-after': '30' }).hint).toContain('about 30 seconds');
    expect(limited(new Headers({ 'retry-after': '1' })).hint).toContain('about 1 second,');
    expect(limited(new Headers({ 'retry-after': '120' })).hint).toContain('about 2 minutes');
    expect(limited({ 'retry-after': 45 }).hint).toContain('about 45 seconds');
  });

  it('falls back to general advice for a missing, odd or absurd value', () => {
    for (const headers of [undefined, {}, { 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' }, { 'retry-after': '0' }, { 'retry-after': '-5' }, { 'retry-after': '999999' }]) {
      const error = limited(headers);
      expect(error.code).toBe('rate-limit');
      expect(error.hint).toBe('Wait a minute and try again, or check the plan and limits on your provider account.');
    }
  });
});
