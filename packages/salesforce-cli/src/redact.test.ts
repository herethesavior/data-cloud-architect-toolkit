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

  it('redacts Basic auth, URL userinfo, prefixed credential keys, and bearer tails', () => {
    expect(redactSensitive('Authorization: Basic dXNlcjpwYXNzd29yZA==')).not.toContain('dXNlcjpwYXNzd29yZA');
    expect(redactSensitive('see https://alice:s3cr3tpass@example.my.salesforce.com/path')).not.toContain('s3cr3tpass');
    expect(redactSensitive('{"my_password":"hunter2-secret"}')).not.toContain('hunter2-secret');
    expect(redactSensitive('clientSecretKey=abc123def456')).not.toContain('abc123def456');
    // Salesforce session tokens contain '!': the whole value must go, not
    // just the part before the first bang.
    const bearer = redactSensitive('Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456!TAILSECRETOLONGXXXX');
    expect(bearer).not.toContain('TAILSECRETOLONGXXXX');
    // Non-credential lookalikes stay readable JSON.
    expect(redactSensitive('{"tokenCount":5,"name":"x"}')).toBe('{"tokenCount":5,"name":"x"}');
  });

  it('redacts dotted credential keys and array-valued credentials', () => {
    const dotted = redactSensitive('{"auth.accessToken":"sk-live-1234567890","a.b.client_secret":"shh-secret-value"}');
    expect(dotted).not.toContain('sk-live-1234567890');
    expect(dotted).not.toContain('shh-secret-value');
    expect(() => JSON.parse(dotted)).not.toThrow();

    const array = redactSensitive('{"tokens":["first-secret-value","second-secret-value"],"name":"x"}');
    expect(array).not.toContain('first-secret-value');
    expect(array).not.toContain('second-secret-value');
    expect(array).toContain('"name":"x"');
    expect(() => JSON.parse(array)).not.toThrow();
  });

  it('redacts mixed, numeric, and nested credential arrays and numeric scalars', () => {
    const mixed = redactSensitive('{"token":["secretvalue123",123]}');
    expect(mixed).not.toContain('secretvalue123');
    expect(() => JSON.parse(mixed)).not.toThrow();
    const numeric = redactSensitive('{"token":123456789012}');
    expect(numeric).not.toContain('123456789012');
    expect(() => JSON.parse(numeric)).not.toThrow();
    const nested = redactSensitive('{"secret":[["nestedsecretvalue"]]}');
    expect(nested).not.toContain('nestedsecretvalue');
    expect(() => JSON.parse(nested)).not.toThrow();
    // Non-sensitive numeric/array values stay intact.
    expect(redactSensitive('{"tokenCount":5,"ids":[1,2]}')).toBe('{"tokenCount":5,"ids":[1,2]}');
    // Keys ending in an id/key tail redact too; empty arrays stay empty.
    expect(redactSensitive('{"token_id":98765}')).not.toContain('98765');
    expect(redactSensitive('{"token":[]}')).toBe('{"token":[]}');
    // An unterminated first array must not shield later credential arrays.
    const prose = redactSensitive('"token": [oops "password": ["leakme"]');
    expect(prose).not.toContain('leakme');
  });

  it('stays linear on long quote-free output', () => {
    const noise = 'x'.repeat(1_000_000);
    expect(redactSensitive(noise)).toBe(noise);
  });

  it('keeps non-sensitive CLI text intact', () => {
    expect(redactSensitive('Connected')).toBe('Connected');
  });
});
