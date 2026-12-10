import { describe, expect, it } from 'vitest';
import { redactSensitive } from './redact.ts';

describe('redactSensitive', () => {
  it('redacts access token JSON fields', () => {
    const output = '{"result":{"accessToken":"00Dd200000Li8SP!AQEAQOZ_1ZzpzaDXV"}}';
    const redacted = redactSensitive(output);
    expect(redacted).toContain('"accessToken":"[REDACTED]"');
    expect(redacted).not.toContain('AQEAQOZ');
    expect(() => JSON.parse(redacted)).not.toThrow();
  });

  it('redacts auth URLs and bearer values', () => {
    expect(redactSensitive('force://PlatformCLI:secret@demo.my.salesforce.com')).not.toContain('secret@');
    expect(redactSensitive('Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456')).toContain('[REDACTED]');
  });

  it('redacts snake_case credential JSON fields', () => {
    const output = '{"access_token":"ya29.AHES6ZRnI-Odlf5ACg3xxK3w5","client_secret":"abc123def456","refresh_token":"zz987654321"}';
    const redacted = redactSensitive(output);
    expect(redacted).not.toContain('ya29.AHES6ZRnI');
    expect(redacted).not.toContain('abc123def456');
    expect(redacted).not.toContain('zz987654321');
    expect(redacted).toContain('"access_token":"[REDACTED]"');
    expect(() => JSON.parse(redacted)).not.toThrow();
  });

  it('keeps non-sensitive CLI text intact', () => {
    expect(redactSensitive('Connected')).toBe('Connected');
  });
});
