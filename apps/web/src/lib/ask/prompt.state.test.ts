import { describe, expect, it } from 'vitest';
import { demoInventory } from '@dcat/test-fixtures';
import { buildDigest, buildUserMessage, SYSTEM_PROMPT } from './prompt.ts';
import { askInventoryState } from './snapshotState.ts';
import { loadingSnapshot } from './snapshotState.fixtures.ts';

const stateOf = (inventory: Parameters<typeof askInventoryState>[0]) => askInventoryState(inventory, { hasContext: true });

describe('buildDigest with a snapshot state', () => {
  it('is exactly the same as before for a complete snapshot', () => {
    expect(buildDigest(demoInventory, stateOf(demoInventory))).toBe(buildDigest(demoInventory));
  });

  it('says what is still loading, and that an exact name can still be read', () => {
    const snapshot = loadingSnapshot(['dmos', 'mappings']);
    const digest = buildDigest(snapshot, stateOf(snapshot));
    expect(digest).toMatch(/Inventory still loading: \d+ of \d+ types of metadata are in \(still loading: .*DMOs.*\)\./);
    expect(digest).toMatch(/exact API name can be read from the org directly/);
    // The same families are not also listed as "Not fully loaded".
    expect(digest).not.toMatch(/Not fully loaded/);
    expect(digest.split('\n').length).toBeLessThanOrEqual(5);
    expect(digest.length).toBeLessThan(800);
  });

  it('says plainly that nothing has arrived yet, and lists no counts', () => {
    const digest = buildDigest(loadingSnapshot([]), stateOf(null));
    expect(digest).toMatch(/No snapshot has arrived yet/);
    expect(digest).not.toMatch(/Contains:/);
    expect(digest).not.toMatch(/Snapshot generated/);
  });

  it('keeps what this user cannot read apart from what has not loaded', () => {
    const snapshot = loadingSnapshot([], {
      capabilities: [
        ...demoInventory.capabilities.filter((capability) => capability.family !== 'segments'),
        { family: 'segments', status: 'forbidden', endpoint: '/ssot/segments', apiVersion: '65.0', message: 'No access', durationMs: 1, itemCount: 0 },
      ],
    });
    snapshot.progress = undefined;
    const digest = buildDigest(snapshot, stateOf(snapshot));
    expect(digest).toMatch(/Not readable by this user: Segments \(forbidden\)\./);
    expect(digest).not.toMatch(/Not fully loaded: .*segments/);
  });

  it('describes an empty org and a Data 360 that is switched off', () => {
    const empty = { ...demoInventory, dlos: [], dmos: [], mappings: [], dataStreams: [], dataTransforms: [], calculatedInsights: [], segments: [], progress: undefined };
    expect(buildDigest(empty, stateOf(empty))).toMatch(/no Data 360 objects/);
  });

  it('goes into the first message the model reads', () => {
    const snapshot = loadingSnapshot(['dmos']);
    const message = buildUserMessage('What is loaded?', snapshot, [], stateOf(snapshot));
    expect(message).toMatch(/^Org: demo-uat/);
    expect(message).toMatch(/Inventory still loading/);
    expect(message.endsWith('Question: What is loaded?')).toBe(true);
  });
});

describe('the system prompt', () => {
  it('tells the model not to claim a record does not exist while its type is still loading', () => {
    expect(SYSTEM_PROMPT).toMatch(/say it has not loaded yet, never that it does not exist/);
    expect(SYSTEM_PROMPT).toMatch(/say when a record was read live/);
  });
});
