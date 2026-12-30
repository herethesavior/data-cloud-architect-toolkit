import { describe, expect, it } from 'vitest';
import { RESOURCE_FAMILIES } from '@dcat/core';
import { planRefresh, parseRefreshCommand, REFRESH_TARGETS } from './refreshPlan.ts';

describe('planRefresh', () => {
  it('reloads what was asked for plus what it joins to, and says so', () => {
    const plan = planRefresh(['dmos'], 'The DMO list looks old.')!;
    expect(plan.families).toEqual(['mappings', 'dmos']);
    expect(plan.asked).toBe('DMOs');
    expect(plan.alsoReloads).toEqual(['mappings']);
    expect(plan.everything).toBe(false);
    expect(plan.reason).toBe('The DMO list looks old.');
  });

  it('puts families in the order the app loads them, whatever order they were asked in', () => {
    const plan = planRefresh(['transforms', 'streams'])!;
    expect(plan.families).toEqual(RESOURCE_FAMILIES.filter((family) => plan.families.includes(family)));
    expect(plan.asked).toBe('data transforms and data streams');
  });

  it('knows when it is everything', () => {
    expect(planRefresh(['all'])).toMatchObject({ everything: true, asked: 'the whole inventory', alsoReloads: [] });
    expect(planRefresh(['all'])!.families).toEqual([...RESOURCE_FAMILIES]);
  });

  it('ignores anything that is not on the fixed list, and makes no plan from nothing', () => {
    expect(planRefresh([])).toBeNull();
    expect(planRefresh(['rm -rf', '/ssot/segments', 42, null])).toBeNull();
    expect(planRefresh(['segments', '/etc/passwd'])!.families).toEqual(['segments']);
  });

  it('has a target for every kind of metadata, and each one maps to real families', () => {
    for (const target of REFRESH_TARGETS) {
      const plan = planRefresh([target])!;
      expect(plan.families.length).toBeGreaterThan(0);
      for (const family of plan.families) expect(RESOURCE_FAMILIES).toContain(family);
    }
  });

  it('bounds the reason it shows', () => {
    expect(planRefresh(['dlos'], `x${' y'.repeat(400)}`)!.reason.length).toBeLessThanOrEqual(200);
  });
});

describe('parseRefreshCommand', () => {
  it('recognises a short instruction to refresh something', () => {
    expect(parseRefreshCommand('refresh DMOs')).toEqual(['dmos']);
    expect(parseRefreshCommand('Please reload the data lake objects')).toEqual(['dlos']);
    expect(parseRefreshCommand('refresh mappings and data streams')).toEqual(expect.arrayContaining(['mappings', 'streams']));
    expect(parseRefreshCommand('can you refresh my segments.')).toEqual(['segments']);
    expect(parseRefreshCommand('update the calculated insights')).toEqual(['insights']);
  });

  it('understands "everything" and "the inventory"', () => {
    expect(parseRefreshCommand('refresh everything')).toEqual(['all']);
    expect(parseRefreshCommand('refresh the inventory')).toEqual(['all']);
    expect(parseRefreshCommand('reload all metadata')).toEqual(['all']);
  });

  it('leaves real questions to the model', () => {
    expect(parseRefreshCommand('why did the DMO refresh fail?')).toBeNull();
    expect(parseRefreshCommand('How is Enrich Order Items built?')).toBeNull();
    expect(parseRefreshCommand('when was the stream last refreshed')).toBeNull();
    expect(parseRefreshCommand('refresh')).toBeNull();
    expect(parseRefreshCommand('refresh the dashboard colours')).toBeNull();
    expect(parseRefreshCommand(`refresh ${'dmos '.repeat(40)}`)).toBeNull();
    expect(parseRefreshCommand('')).toBeNull();
  });

  it('does not take a request for an answer for a command, just because it mentions a noun', () => {
    expect(parseRefreshCommand('Update me on the stream health')).toBeNull();
    expect(parseRefreshCommand('Refresh me on how the transforms work')).toBeNull();
    expect(parseRefreshCommand('update the segments and then explain what changed')).toBeNull();
    expect(parseRefreshCommand('reload the DMOs, mappings and streams now')).toEqual(expect.arrayContaining(['dmos', 'mappings', 'streams']));
    expect(parseRefreshCommand('please refresh all the data streams again')).toEqual(['streams']);
    // The small words people put around the names are fine.
    expect(parseRefreshCommand('refresh everything in the org')).toEqual(['all']);
    expect(parseRefreshCommand("update all the metadata in my org's inventory")).toEqual(['all']);
    expect(parseRefreshCommand('reload the DMOs for this org')).toEqual(['dmos']);
    expect(parseRefreshCommand('refresh every stream')).toEqual(['streams']);
  });
});
