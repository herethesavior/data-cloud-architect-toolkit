import { describe, expect, it } from 'vitest';
import { RESOURCE_FAMILIES } from '@dcat/core';
import type { InventorySnapshot } from '@dcat/core';
import { demoInventory } from '@dcat/test-fixtures';
import { createWorkspaceContext } from '../workspace.ts';
import { loadingSnapshot } from './snapshotState.fixtures.ts';
import { askInventoryState, describeLoading, isListComplete, mayStillArrive, placeholderSnapshot } from './snapshotState.ts';

describe('askInventoryState', () => {
  it('says there is no org before one is chosen', () => {
    expect(askInventoryState(null, { hasContext: false }).phase).toBe('no-org');
  });

  it('says discovering before the first batch, and reports a failure that happened first', () => {
    expect(askInventoryState(null, { hasContext: true }).phase).toBe('discovering');
    expect(askInventoryState(null, { hasContext: true, error: 'The CLI was not found.' })).toMatchObject({
      phase: 'error',
      message: 'The CLI was not found.',
    });
  });

  it('treats the placeholder snapshot as "nothing has arrived yet"', () => {
    const context = createWorkspaceContext('live', { ...demoInventory.org, alias: 'prod' })!;
    const placeholder = placeholderSnapshot(context);
    expect(placeholder.generatedAt).toBe('');
    expect(askInventoryState(placeholder, { hasContext: true }).phase).toBe('discovering');
    expect(placeholder.dmos).toEqual([]);
  });

  it('reports a snapshot that is still loading, with what is pending in plain words', () => {
    const state = askInventoryState(loadingSnapshot(['dmos', 'mappings']), { hasContext: true });
    expect(state.phase).toBe('loading');
    expect(state.pendingFamilies).toEqual(['mappings', 'dmos']);
    expect(state.pending).toEqual(expect.arrayContaining(['DMOs', 'Mappings']));
    expect(state.doneFamilies).toBe(RESOURCE_FAMILIES.length - 2);
    expect(describeLoading(state)).toMatch(/Still loading: \d+ of \d+ types of metadata are in/);
  });

  it('is complete for the finished demo org and has nothing pending', () => {
    const state = askInventoryState(demoInventory, { hasContext: true });
    expect(state.phase).toBe('complete');
    expect(state.pendingFamilies).toEqual([]);
    expect(describeLoading(state)).toBeNull();
  });

  it('is partial once loading has stopped with a family missing, and empty for an org with nothing', () => {
    const stopped = loadingSnapshot(['segments']);
    stopped.progress = { ...stopped.progress!, state: 'partial' };
    expect(askInventoryState(stopped, { hasContext: true }).phase).toBe('partial');

    const empty: InventorySnapshot = {
      ...demoInventory,
      dlos: [], dmos: [], mappings: [], dataStreams: [], dataTransforms: [], calculatedInsights: [], segments: [],
      activations: [], relationships: [], progress: undefined,
    };
    expect(askInventoryState(empty, { hasContext: true }).phase).toBe('empty');
  });

  it('does not call an org empty when this user simply cannot read it', () => {
    const forbidden = (family: string) => ({ family: family as never, status: 'forbidden' as const, endpoint: `/ssot/${family}`, apiVersion: '65.0', message: 'No access', durationMs: 1, itemCount: 0 });
    const blocked: InventorySnapshot = {
      ...demoInventory,
      dlos: [], dmos: [], mappings: [], dataStreams: [], dataTransforms: [], calculatedInsights: [], segments: [], activations: [], relationships: [], progress: undefined,
      capabilities: ['dlos', 'dmos', 'data-streams', 'data-transforms'].map(forbidden),
    };
    const state = askInventoryState(blocked, { hasContext: true });
    expect(state.phase).toBe('partial');
    expect(state.unreadable.length).toBeGreaterThan(0);
  });

  it('keeps unreadable families out of "pending": a live read would fail the same way', () => {
    const snapshot = loadingSnapshot(['segments']);
    snapshot.capabilities = [...snapshot.capabilities.filter((capability) => capability.family !== 'segments'),
      { family: 'segments', status: 'forbidden', endpoint: '/ssot/segments', apiVersion: '65.0', message: 'No access', durationMs: 1, itemCount: 0 }];
    const state = askInventoryState(snapshot, { hasContext: true });
    expect(state.unreadable).toEqual([{ family: 'segments', label: 'Segments', status: 'forbidden' }]);
    expect(state.pendingFamilies).not.toContain('segments');
  });
});

describe('mayStillArrive', () => {
  it('is true only for a family that is still loading and that this user can read', () => {
    const state = askInventoryState(loadingSnapshot(['dmos']), { hasContext: true });
    expect(mayStillArrive(state, 'dmos')).toBe(true);
    expect(mayStillArrive(state, 'dlos')).toBe(false);
    expect(isListComplete(state, 'dmos')).toBe(false);
    expect(isListComplete(state, 'dlos')).toBe(true);
  });

  it('is true for everything before the first batch, and false once everything is in', () => {
    const before = askInventoryState(null, { hasContext: true });
    expect(mayStillArrive(before, 'dmos')).toBe(true);
    expect(isListComplete(before, 'dmos')).toBe(false);
    expect(mayStillArrive(askInventoryState(demoInventory, { hasContext: true }), 'dmos')).toBe(false);
  });
});
