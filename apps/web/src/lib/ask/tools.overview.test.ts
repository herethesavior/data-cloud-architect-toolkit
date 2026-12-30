import { describe, expect, it, vi } from 'vitest';
import { buildLineageGraph } from '@dcat/exporters';
import { demoInventory } from '@dcat/test-fixtures';
import type { InventorySnapshot } from '@dcat/core';
import { RESOURCE_FAMILIES } from '@dcat/core';
import type { RefreshProposal } from './refreshPlan.ts';
import { loadingSnapshot } from './snapshotState.fixtures.ts';
import { ASK_TOOLS, runTool } from './tools.ts';
import type { ToolContext } from './tools.ts';

function contextFor(inventory: InventorySnapshot = demoInventory, extra: Partial<ToolContext> = {}): ToolContext {
  return { inventory, graph: buildLineageGraph(inventory), loadExplanation: vi.fn(async () => null), ...extra };
}

async function call(name: string, input: Record<string, unknown>, context: ToolContext) {
  const outcome = await runTool(name, input, context);
  return { ...outcome, data: JSON.parse(outcome.content) as Record<string, any> };
}

describe('org_overview', () => {
  it('answers a broad question in one result, with what DCAT cannot see', async () => {
    const result = await call('org_overview', {}, contextFor());
    expect(result.isError).toBe(false);
    expect(result.data.totals.dataStreams).toBe(demoInventory.dataStreams.length);
    expect(result.data.sources[0].source).toBe('Salesforce CRM');
    expect(result.data.cannotSee.join(' ')).toMatch(/Monitoring Center/);
    expect(result.data.next).toMatch(/health_check/);
    expect(result.data.stillLoading).toBeUndefined();
    expect(result.summary).toMatch(/^Summarised the org: \d+ objects across \d+ data spaces?$/);
    // A summary is bounded: a model reads it, so it is a few lines, not the org.
    expect(result.content.length).toBeLessThan(5_000);
  });

  it('says what is still loading instead of presenting partial counts as the whole org', async () => {
    const result = await call('org_overview', {}, contextFor(loadingSnapshot(['dmos', 'mappings'])));
    expect(result.data.stillLoading).toMatch(/Still loading: .*Counts for these are partial/);
  });

  it('does not summarise an org that has not arrived, or one without Data 360', async () => {
    const before = await call('org_overview', {}, contextFor({ ...demoInventory, generatedAt: '' }));
    expect(before.data.note).toMatch(/has not started to arrive/);
    expect(before.data.totals).toBeUndefined();
  });

  it('names what this user cannot read', async () => {
    const blocked: InventorySnapshot = {
      ...demoInventory,
      capabilities: [
        ...demoInventory.capabilities.filter((capability) => capability.family !== 'segments'),
        { family: 'segments', status: 'forbidden', endpoint: '/ssot/segments', apiVersion: '65.0', message: 'No access', durationMs: 1, itemCount: 0 },
      ],
    };
    const result = await call('org_overview', {}, contextFor(blocked));
    expect(result.data.notReadable).toEqual(['Segments (forbidden)']);
  });
});

describe('health_check', () => {
  it('lists what is failing with citable refs, and says where the run logs are', async () => {
    const result = await call('health_check', {}, contextFor());
    expect(result.isError).toBe(false);
    const names = result.data.problems.shown.map((item: { name: string; issue: string }) => `${item.name}: ${item.issue}`);
    expect(names).toEqual(expect.arrayContaining(['Cases Stream: last run failed']));
    expect(result.data.problems.shown[0].ref).toMatch(/^stream:/);
    expect(result.evidence).toEqual(expect.arrayContaining(['stream:Cases_Stream']));
    expect(result.data.whereElse).toMatch(/Monitoring Center/);
    expect(result.data.rules.join(' ')).toMatch(/not proof/);
  });

  it('can be narrowed to one kind of finding', async () => {
    const unused = await call('health_check', { focus: 'unused' }, contextFor());
    expect(unused.data.problems).toBeUndefined();
    expect(unused.data.stale).toBeUndefined();
    expect(unused.data.unused).toBeDefined();
    const problems = await call('health_check', { focus: 'problems' }, contextFor());
    expect(problems.data.unused).toBeUndefined();
  });

  it('refuses to judge an org that has not arrived', async () => {
    const result = await call('health_check', {}, contextFor({ ...demoInventory, generatedAt: '' }));
    expect(result.data.note).toMatch(/nothing can be checked yet/);
  });

  it('tells the model when findings may be incomplete because loading is not done', async () => {
    const result = await call('health_check', {}, contextFor(loadingSnapshot(['data-streams'])));
    expect(result.data.stillLoading).toMatch(/Still loading: .*Findings may be incomplete/);
  });
});

describe('suggest_refresh: the model can only offer, never run', () => {
  it('records a proposal for the person to confirm and tells the model nothing was refreshed', async () => {
    const proposals: RefreshProposal[] = [];
    const result = await call('suggest_refresh', { targets: ['dmos'], reason: 'The list looks old.' }, contextFor(demoInventory, { canRefresh: true, proposals }));
    expect(result.isError).toBe(false);
    expect(proposals).toHaveLength(1);
    expect(result.proposal).toBe(proposals[0]);
    expect(proposals[0]).toMatchObject({ asked: 'DMOs', families: ['mappings', 'dmos'] });
    expect(result.data.important).toMatch(/NOTHING has been refreshed/);
    expect(result.data.important).toMatch(/cannot refresh it yourself/);
    // It cites nothing and reads nothing: an offer is not evidence.
    expect(result.evidence).toEqual([]);
  });

  it('is unavailable where refreshing is not offered (hosted, demo, no org)', async () => {
    const result = await call('suggest_refresh', { targets: ['dmos'] }, contextFor(demoInventory, { canRefresh: false, proposals: [] }));
    expect(result.isError).toBe(true);
    expect(result.data.error).toMatch(/on your own computer with a connected org/);
    const missing = await call('suggest_refresh', { targets: ['dmos'] }, contextFor());
    expect(missing.isError).toBe(true);
  });

  it('allows one offer per answer', async () => {
    const proposals: RefreshProposal[] = [];
    const context = contextFor(demoInventory, { canRefresh: true, proposals });
    await call('suggest_refresh', { targets: ['dmos'] }, context);
    const second = await call('suggest_refresh', { targets: ['all'] }, context);
    expect(second.isError).toBe(true);
    expect(proposals).toHaveLength(1);
  });

  it('accepts only the fixed list of things to reload', async () => {
    const proposals: RefreshProposal[] = [];
    const context = contextFor(demoInventory, { canRefresh: true, proposals });
    const bad = await call('suggest_refresh', { targets: ['/ssot/segments', 'sf org logout', 7] }, context);
    expect(bad.isError).toBe(true);
    expect(proposals).toHaveLength(0);
    const mixed = await call('suggest_refresh', { targets: ['transforms', '; rm -rf /'] }, context);
    expect(mixed.isError).toBe(false);
    expect(proposals[0]!.families.every((family) => (RESOURCE_FAMILIES as readonly string[]).includes(family))).toBe(true);
    expect(proposals[0]!.targets).toEqual(['transforms']);
  });

  it('has no way to run anything: it is the only refresh-related tool and its schema offers only names', () => {
    const tool = ASK_TOOLS.find((entry) => entry.spec.name === 'suggest_refresh')!;
    const schema = JSON.stringify(tool.spec.inputSchema);
    expect(schema).not.toMatch(/path|command|url/i);
    expect(ASK_TOOLS.filter((entry) => /refresh|reload/i.test(entry.spec.name))).toHaveLength(1);
    expect(tool.spec.description).toMatch(/does NOT refresh anything/);
  });
});
