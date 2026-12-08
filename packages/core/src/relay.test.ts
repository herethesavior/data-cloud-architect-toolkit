import { describe, expect, it } from 'vitest';
import { relayOperationSchema } from './relay.ts';

describe('relayOperationSchema', () => {
  it('accepts a scoped inventory refresh with known families', () => {
    const parsed = relayOperationSchema.parse({
      operation: 'inventory.start',
      alias: 'prod-org',
      refresh: true,
      families: ['dlos', 'mappings', 'data-streams'],
    });

    expect(parsed).toMatchObject({ operation: 'inventory.start', refresh: true });
  });

  it('accepts the calculated-insights family in scoped refresh and status operations', () => {
    // The hosted Worker validates relay operations with this shared schema, so
    // accepting the new family here is what lets a current bridge be asked for it.
    expect(relayOperationSchema.parse({
      operation: 'inventory.start',
      alias: 'prod-org',
      families: ['calculated-insights'],
    })).toMatchObject({ operation: 'inventory.start', families: ['calculated-insights'] });
    expect(relayOperationSchema.parse({
      operation: 'inventory.status',
      alias: 'prod-org',
      sessionId: 'session-1',
      family: 'calculated-insights',
    })).toMatchObject({ operation: 'inventory.status', family: 'calculated-insights' });
  });

  it('rejects an empty or unknown refresh family list', () => {
    expect(() => relayOperationSchema.parse({
      operation: 'inventory.start',
      alias: 'prod-org',
      families: [],
    })).toThrow();
    expect(() => relayOperationSchema.parse({
      operation: 'inventory.start',
      alias: 'prod-org',
      families: ['not-a-family'],
    })).toThrow();
  });
});
