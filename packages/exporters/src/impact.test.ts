import { describe, expect, it } from 'vitest';
import { RESOURCE_FAMILIES } from '@dcat/core';
import { demoInventory } from '@dcat/test-fixtures';
import {
  analyzeImpact,
  buildImpactTargets,
  describeImpactFilters,
  exportImpactCsv,
  exportImpactJson,
  exportImpactMarkdown,
  exportImpactText,
  IMPACT_CONFIDENCE_LABELS,
  impactEvidenceText,
  impactIncompleteFamilies,
  impactReviewChecklist,
  impactSnapshotComplete,
  impactSnapshotSettled,
  resolveImpactTarget,
} from './impact.ts';

function target(id: string) {
  const resolved = resolveImpactTarget(demoInventory, id);
  if (!resolved) throw new Error(`Missing test target: ${id}`);
  return resolved;
}

/**
 * T -> A (mapping) -> B (relationship) -> X (missing mapping target), with
 * X -> T (relationship): X is 3 hops downstream but 1 hop upstream of T.
 */
function cyclicInventory() {
  const cyclic = structuredClone(demoInventory);
  cyclic.dlos = cyclic.dlos.filter((entry) => entry.apiName === 'Account_DLO__dll');
  cyclic.dmos = cyclic.dmos.filter((entry) =>
    ['Account_DMO__dlm', 'Contact_DMO__dlm'].includes(entry.apiName));
  cyclic.dataStreams = [];
  cyclic.dataTransforms = [];
  cyclic.calculatedInsights = [];
  cyclic.segments = [];
  cyclic.activations = [];
  cyclic.activationTargets = [];
  cyclic.identityResolutions = [];
  cyclic.dataGraphs = [];
  cyclic.dataActions = [];
  cyclic.dataActionTargets = [];
  const accountMap = cyclic.mappings.find((entry) => entry.apiName === 'Account_MAP__dlm')!;
  cyclic.mappings = [
    accountMap,
    {
      ...accountMap,
      apiName: 'Contact_Missing_MAP__dlm',
      sourceObject: 'Contact_DMO__dlm',
      targetObject: 'Missing_DMO__dlm',
      fieldMappings: [],
    },
  ];
  cyclic.relationships = [
    {
      id: 'account-contact',
      source: 'Account_DMO__dlm',
      target: 'Contact_DMO__dlm',
      label: 'ContactId',
      cardinality: null,
      certainty: 'confirmed',
      provenance: accountMap.provenance,
    },
    {
      id: 'missing-account',
      source: 'Missing_DMO__dlm',
      target: 'Account_DLO__dll',
      label: 'AccountId',
      cardinality: null,
      certainty: 'confirmed',
      provenance: accountMap.provenance,
    },
  ];
  return cyclic;
}

describe('change impact analysis', () => {
  it('indexes objects, fields, and relationships without inventing targets', () => {
    const targets = buildImpactTargets(demoInventory);
    expect(targets).toContainEqual(expect.objectContaining({
      id: 'dlo:Account_DLO__dll',
      kind: 'object',
      label: 'Account DLO',
    }));
    expect(targets).toContainEqual(expect.objectContaining({
      id: 'field:dmo:Account_DMO__dlm:Industry',
      kind: 'field',
      fieldApiName: 'Industry',
      objectApiName: 'Account_DMO__dlm',
    }));
    expect(targets).toContainEqual(expect.objectContaining({
      id: 'relationship:order-account',
      kind: 'relationship',
      relationshipId: 'order-account',
    }));
    expect(resolveImpactTarget(demoInventory, 'DLO:ACCOUNT_DLO__DLL')?.id).toBe('dlo:Account_DLO__dll');
    expect(resolveImpactTarget(demoInventory, 'field:nope')).toBeNull();
  });

  it('traces direct downstream object dependencies from a DLO', () => {
    const result = analyzeImpact(demoInventory, target('dlo:Account_DLO__dll'), {
      direction: 'downstream',
      depth: 'direct',
    });
    expect(result.downstreamCount).toBeGreaterThan(0);
    expect(result.upstreamCount).toBe(0);
    expect(result.items.some((item) =>
      item.group === 'mappings' && item.label.includes('Account_MAP__dlm'))).toBe(true);
    expect(result.items.some((item) =>
      item.group === 'objects' && item.id === 'dmo:Account_DMO__dlm')).toBe(true);
    expect(result.items.every((item) => item.hop === 1 || item.group === 'gaps')).toBe(true);
  });

  it('traces audiences, profiles/graphs, and actions downstream of a DMO', () => {
    const result = analyzeImpact(demoInventory, target('dmo:Account_DMO__dlm'), {
      direction: 'downstream',
      depth: 'all',
    });
    const kinds = new Set(result.items.map((item) => item.kind));
    expect(kinds.has('segment')).toBe(true);
    expect(kinds.has('activation')).toBe(true);
    expect(kinds.has('graph')).toBe(true);
    expect(kinds.has('dataaction')).toBe(true);
    expect(kinds.has('actiontarget')).toBe(true);
    const groups = new Set(result.items.map((item) => item.group));
    expect(groups.has('audiences')).toBe(true);
    expect(groups.has('profiles')).toBe(true);
    expect(groups.has('actions')).toBe(true);
    // New-family flow items point at the audiences explorer, never carry
    // cardinality, and identity inputs show up upstream of the unified path.
    const audienceItems = result.items.filter((item) => item.explorer === 'audiences');
    expect(audienceItems.length).toBeGreaterThan(0);
    expect(audienceItems.every((item) => item.cardinality === null)).toBe(true);

    const fromDlo = analyzeImpact(demoInventory, target('dlo:Account_DLO__dll'), {
      direction: 'downstream',
      depth: 'all',
    });
    expect(fromDlo.items.some((item) => item.kind === 'identity' && item.group === 'profiles')).toBe(true);
  });

  it('only claims an exact field dependency when the snapshot names that field', () => {
    const mapped = analyzeImpact(demoInventory, target('field:dlo:Account_DLO__dll:Industry'), {
      direction: 'downstream',
    });
    expect(mapped.exactFieldMatchCount).toBe(1);
    const fieldStep = mapped.items.flatMap((item) => item.steps)
      .find((step) => step.kind === 'field-mapping');
    expect(fieldStep?.label).toContain('Industry → Industry');
    expect(impactEvidenceText(mapped.items.find((item) => item.group === 'mappings')!))
      .toContain('Industry → Industry');

    const extended = structuredClone(demoInventory);
    const accountDlo = extended.dlos.find((entry) => entry.apiName === 'Account_DLO__dll');
    expect(accountDlo).toBeDefined();
    accountDlo!.fields.push({ ...accountDlo!.fields[0]!, apiName: 'UnmappedField', label: 'Unmapped Field' });
    const unmapped = analyzeImpact(
      extended,
      resolveImpactTarget(extended, 'field:dlo:Account_DLO__dll:UnmappedField')!,
      { direction: 'downstream' },
    );
    expect(unmapped.exactFieldMatchCount).toBe(0);
    expect(unmapped.items.some((item) =>
      item.steps.some((step) => step.objectLevelOnly && step.confidence === 'derived'))).toBe(true);
  });

  it('keeps relationship confidence and exposes join hints as review evidence', () => {
    const result = analyzeImpact(demoInventory, target('relationship:order-account'), {
      direction: 'both',
    });
    const relationship = result.items.filter((item) => item.group === 'relationships');
    expect(relationship.length).toBeGreaterThan(0);
    expect(relationship.some((item) => item.certainty === 'inferred' && item.confidence === 'derived')).toBe(true);
    expect(result.downstreamCount).toBeGreaterThan(0);
    expect(result.upstreamCount).toBeGreaterThan(0);
  });

  it('carries structured cardinality on relationship items only', () => {
    const inventory = structuredClone(demoInventory);
    const relationship = inventory.relationships.find((entry) => entry.id === 'order-account')!;
    relationship.cardinality = 'ManyToOne';
    const resolved = resolveImpactTarget(inventory, 'relationship:order-account')!;
    const result = analyzeImpact(inventory, resolved, { direction: 'both' });

    const relationships = result.items.filter((item) => item.group === 'relationships');
    expect(relationships.length).toBeGreaterThan(0);
    expect(relationships[0]!.cardinality).toEqual({ canonical: 'N:1', raw: 'ManyToOne' });
    expect(result.items.filter((item) => item.group !== 'relationships')
      .every((item) => item.cardinality === null)).toBe(true);
  });

  it('groups Calculated Insights that read the changed DMO', () => {
    const result = analyzeImpact(demoInventory, target('dmo:Account_DMO__dlm'), {
      direction: 'downstream',
      depth: 'all',
    });
    const insights = result.items.filter((item) => item.group === 'insights');
    expect(insights.length).toBeGreaterThan(0);
    expect(insights.some((item) => item.label.includes('Account Engagement Score'))).toBe(true);
    expect(insights.every((item) => item.cardinality === null && item.explorer === 'lineage')).toBe(true);
  });

  it('separates direct impact from the full reachable path', () => {
    const direct = analyzeImpact(demoInventory, target('dlo:Account_DLO__dll'), {
      direction: 'downstream',
      depth: 'direct',
    });
    const all = analyzeImpact(demoInventory, target('dlo:Account_DLO__dll'), {
      direction: 'downstream',
      depth: 'all',
    });
    expect(all.totalCount).toBeGreaterThan(direct.totalCount);
    expect(all.items.some((item) => item.hop > 1)).toBe(true);
  });

  it('surfaces unresolved references as gaps instead of silently dropping them', () => {
    const broken = structuredClone(demoInventory);
    const mapping = broken.mappings.find((entry) => entry.apiName === 'Account_MAP__dlm');
    expect(mapping).toBeDefined();
    mapping!.targetObject = 'Missing_DMO__dlm';

    const result = analyzeImpact(broken, resolveImpactTarget(broken, 'dlo:Account_DLO__dll')!, {
      direction: 'downstream',
    });
    expect(result.items.some((item) => item.group === 'gaps')).toBe(true);
    expect(result.items.some((item) => item.confidence === 'missing')).toBe(true);
    expect(IMPACT_CONFIDENCE_LABELS.missing).toBe('Missing reference');
  });

  it('reports snapshot completeness from the families impact depends on', () => {
    expect(impactSnapshotComplete(demoInventory)).toBe(true);
    const incomplete = structuredClone(demoInventory);
    const capability = incomplete.capabilities.find((entry) => entry.family === 'mappings');
    expect(capability).toBeDefined();
    capability!.status = 'unsupported';
    expect(impactSnapshotComplete(incomplete)).toBe(false);

    const inFlight = structuredClone(demoInventory);
    inFlight.progress = {
      sessionId: 'session-1',
      generation: 'generation-1',
      state: 'running',
      loaded: 10,
      total: null,
      families: RESOURCE_FAMILIES.map((family) => ({
        family,
        status: family === 'dlos' ? 'partial' : 'complete',
        loaded: family === 'dlos' ? 10 : 0,
        total: null,
        pagesFetched: 1,
        hasMore: family === 'dlos',
        error: null,
        errorStatus: null,
      })),
      message: 'Loading metadata in small batches.',
    };
    expect(impactSnapshotComplete(inFlight)).toBe(false);
  });

  it('carries the full evidence chain on multi-hop items', () => {
    const result = analyzeImpact(demoInventory, target('dlo:Account_DLO__dll'), {
      direction: 'downstream',
      depth: 'all',
    });
    // Gap items carry no steps by design; every walked item carries its chain.
    const multiHop = result.items.filter((item) => item.hop >= 2 && item.group !== 'gaps');
    expect(multiHop.length).toBeGreaterThan(0);
    expect(multiHop.every((item) => item.steps.length === item.hop)).toBe(true);
    expect(multiHop.every((item) => item.steps[item.steps.length - 1]!.hop === item.hop)).toBe(true);

    // Items past a relationship endpoint keep the relationship as step one.
    const relationship = analyzeImpact(demoInventory, target('relationship:order-account'), {
      direction: 'downstream',
      depth: 'all',
    });
    const pastEndpoint = relationship.items.find((item) =>
      item.hop >= 2 && item.steps[0]?.edgeId === 'relationship:order-account');
    expect(pastEndpoint).toBeDefined();
  });

  it('caps all-paths traversal at maxHops and clamps it to at least 1', () => {
    const unbounded = analyzeImpact(demoInventory, target('dlo:Account_DLO__dll'), {
      direction: 'downstream',
      depth: 'all',
    });
    const capped = analyzeImpact(demoInventory, target('dlo:Account_DLO__dll'), {
      direction: 'downstream',
      depth: 'all',
      maxHops: 2,
    });
    expect(capped.maxHops).toBe(2);
    expect(capped.items.every((item) => item.hop <= 2)).toBe(true);
    expect(capped.totalCount).toBeLessThan(unbounded.totalCount);
    expect(unbounded.maxHops).toBeNull();
    // The cap bounds traversal itself, not just the displayed items.
    expect(capped.summary.visitedNodeCount).toBeLessThan(unbounded.summary.visitedNodeCount);

    const clamped = analyzeImpact(demoInventory, target('dlo:Account_DLO__dll'), {
      direction: 'downstream',
      depth: 'all',
      maxHops: 0,
    });
    const direct = analyzeImpact(demoInventory, target('dlo:Account_DLO__dll'), {
      direction: 'downstream',
      depth: 'direct',
    });
    expect(clamped.maxHops).toBe(1);
    expect(clamped.totalCount).toBe(direct.totalCount);

    // Fractional values floor, oversized values clamp to the documented
    // limit, and NaN is the safest bound (1) — never unbounded. Infinity
    // remains the explicit unbounded sentinel.
    const fractional = analyzeImpact(demoInventory, target('dlo:Account_DLO__dll'), {
      direction: 'downstream', depth: 'all', maxHops: 2.9,
    });
    expect(fractional.maxHops).toBe(2);
    const oversized = analyzeImpact(demoInventory, target('dlo:Account_DLO__dll'), {
      direction: 'downstream', depth: 'all', maxHops: 999,
    });
    expect(oversized.maxHops).toBe(50);
    const nan = analyzeImpact(demoInventory, target('dlo:Account_DLO__dll'), {
      direction: 'downstream', depth: 'all', maxHops: Number.NaN,
    });
    expect(nan.maxHops).toBe(1);
    const infinite = analyzeImpact(demoInventory, target('dlo:Account_DLO__dll'), {
      direction: 'downstream', depth: 'all', maxHops: Infinity,
    });
    expect(infinite.maxHops).toBeNull();
  });

  it('filters by confidence, group, and query without severing paths', () => {
    const sourceOnly = analyzeImpact(demoInventory, target('dmo:Account_DMO__dlm'), {
      direction: 'both',
      depth: 'all',
      confidences: ['source'],
    });
    expect(sourceOnly.items.length).toBeGreaterThan(0);
    expect(sourceOnly.items.every((item) => item.confidence === 'source')).toBe(true);

    const mappingsOnly = analyzeImpact(demoInventory, target('dlo:Account_DLO__dll'), {
      direction: 'downstream',
      depth: 'all',
      groups: ['mappings'],
    });
    expect(mappingsOnly.items.length).toBeGreaterThan(0);
    expect(mappingsOnly.items.every((item) => item.group === 'mappings')).toBe(true);

    const queried = analyzeImpact(demoInventory, target('dmo:Account_DMO__dlm'), {
      direction: 'downstream',
      depth: 'all',
      query: 'account engagement score',
    });
    expect(queried.items.length).toBeGreaterThan(0);
    expect(queried.items.every((item) =>
      `${item.label} ${item.subtitle} ${item.why} ${impactEvidenceText(item)}`
        .toLowerCase().includes('account engagement score'))).toBe(true);
  });

  it('limits a field target to exact links when exactFieldOnly is set', () => {
    const exactOnly = analyzeImpact(demoInventory, target('field:dlo:Account_DLO__dll:Industry'), {
      direction: 'downstream',
      depth: 'all',
      exactFieldOnly: true,
    });
    expect(exactOnly.items.length).toBeGreaterThan(0);
    expect(exactOnly.items.every((item) => {
      const lastStep = item.steps[item.steps.length - 1];
      return lastStep?.kind === 'field-mapping' || lastStep?.kind === 'join-hint';
    })).toBe(true);
    expect(exactOnly.items.every((item) => item.hop === 1)).toBe(true);
    expect(exactOnly.exactFieldMatchCount).toBe(1);

    // The flag is a no-op for object targets.
    const objectPlain = analyzeImpact(demoInventory, target('dlo:Account_DLO__dll'), { direction: 'downstream', depth: 'all' });
    const objectFlagged = analyzeImpact(demoInventory, target('dlo:Account_DLO__dll'), {
      direction: 'downstream',
      depth: 'all',
      exactFieldOnly: true,
    });
    expect(objectFlagged.totalCount).toBe(objectPlain.totalCount);
  });

  it('orders items by the requested sort', () => {
    const byHop = analyzeImpact(demoInventory, target('dlo:Account_DLO__dll'), {
      direction: 'downstream',
      depth: 'all',
      sort: 'hop',
    });
    const hops = byHop.items.map((item) => item.hop);
    expect(hops).toEqual([...hops].sort((left, right) => left - right));

    const byLabel = analyzeImpact(demoInventory, target('dlo:Account_DLO__dll'), {
      direction: 'both',
      depth: 'all',
      sort: 'label',
    });
    const labels = byLabel.items.map((item) => item.label);
    expect(labels).toEqual([...labels].sort((left, right) => left.localeCompare(right)));

    const byConfidence = analyzeImpact(demoInventory, target('dlo:Account_DLO__dll'), {
      direction: 'both',
      depth: 'all',
      sort: 'confidence',
    });
    const rank: Record<string, number> = { source: 0, derived: 1, missing: 2 };
    const ranks = byConfidence.items.map((item) => rank[item.confidence]!);
    expect(ranks).toEqual([...ranks].sort((left, right) => left - right));
  });

  it('summarizes counts that always agree with the item list', () => {
    const result = analyzeImpact(demoInventory, target('dlo:Account_DLO__dll'), {
      direction: 'both',
      depth: 'all',
    });
    const byGroupTotal = Object.values(result.summary.byGroup).reduce((sum, count) => sum + count, 0);
    const byConfidenceTotal = Object.values(result.summary.byConfidence).reduce((sum, count) => sum + count, 0);
    expect(byGroupTotal).toBe(result.totalCount);
    expect(byConfidenceTotal).toBe(result.totalCount);
    expect(result.summary.gapCount).toBe(result.items.filter((item) => item.group === 'gaps').length);
    expect(result.summary.maxHop).toBe(Math.max(0, ...result.items.map((item) => item.hop)));
    expect(result.summary.directDownstreamCount + result.summary.directUpstreamCount).toBe(result.directCount);
    expect(result.summary.visitedNodeCount).toBeGreaterThan(0);
    expect(result.snapshotComplete).toBe(true);

    // Explicitly listing every confidence/group is semantically no filter.
    const explicitAll = analyzeImpact(demoInventory, target('dlo:Account_DLO__dll'), {
      direction: 'downstream',
      confidences: ['missing', 'source', 'derived', 'source'],
      groups: ['gaps', 'actions', 'profiles', 'audiences', 'insights', 'relationships', 'objects', 'streams', 'transforms', 'mappings'],
    });
    expect(explicitAll.filters.confidences).toBeNull();
    expect(explicitAll.filters.groups).toBeNull();
    expect(describeImpactFilters(explicitAll)).toBe('none');
    expect(exportImpactText(explicitAll)).toContain('Filters: none');
  });

  it('anchors gaps on isolated targets at hop 0 instead of dropping them', () => {
    const isolated = structuredClone(demoInventory);
    isolated.dmos = [];
    isolated.mappings = [];
    isolated.dataStreams = [];
    isolated.dataTransforms = [];
    isolated.relationships = [];
    isolated.calculatedInsights = [];
    isolated.segments = [];
    isolated.activations = [];
    isolated.identityResolutions = [];
    isolated.dataGraphs = [];
    isolated.dataActions = [];
    const result = analyzeImpact(isolated, resolveImpactTarget(isolated, 'dlo:Account_DLO__dll')!, {
      direction: 'downstream',
      depth: 'all',
    });
    const orphan = result.items.find((item) => item.group === 'gaps');
    expect(orphan).toBeDefined();
    expect(orphan!.hop).toBe(0);
    expect(orphan!.label).toContain('Account DLO');
  });

  it('treats failed audience families as incomplete but ignores data-spaces', () => {
    const broken = structuredClone(demoInventory);
    broken.capabilities.find((entry) => entry.family === 'segments')!.status = 'error';
    expect(impactSnapshotComplete(broken)).toBe(false);
    expect(impactIncompleteFamilies(broken)).toEqual(['segments']);

    const spacesOnly = structuredClone(demoInventory);
    spacesOnly.capabilities.find((entry) => entry.family === 'data-spaces')!.status = 'error';
    expect(impactSnapshotComplete(spacesOnly)).toBe(true);
    expect(impactIncompleteFamilies(spacesOnly)).toEqual([]);
  });

  it('builds a review checklist from exact links, direct impact, and gaps', () => {
    const broken = structuredClone(demoInventory);
    broken.mappings.find((entry) => entry.apiName === 'Account_MAP__dlm')!.targetObject = 'Missing_DMO__dlm';
    const result = analyzeImpact(broken, resolveImpactTarget(broken, 'field:dlo:Account_DLO__dll:Industry')!, {
      direction: 'downstream',
      depth: 'all',
    });
    const checklist = impactReviewChecklist(result);
    expect(checklist.some((line) => line.startsWith('Update the exact field link'))).toBe(true);
    expect(checklist.some((line) => line.includes('missing-reference gap'))).toBe(true);

    const clean = analyzeImpact(demoInventory, target('dlo:Account_DLO__dll'), { direction: 'downstream' });
    expect(impactReviewChecklist(clean).length).toBeGreaterThan(0);
  });

  it('exports text, Markdown, CSV, and JSON reports of the same analysis', () => {
    const result = analyzeImpact(demoInventory, target('field:dlo:Account_DLO__dll:Industry'), {
      direction: 'downstream',
      depth: 'all',
    });

    const text = exportImpactText(result);
    expect(text).toContain('Change impact: Industry');
    expect(text).toContain('Review checklist:');
    expect(text).toContain('Industry → Industry');

    const markdown = exportImpactMarkdown(result);
    expect(markdown).toContain('# Change impact — Industry');
    expect(markdown).toContain('## Summary');
    expect(markdown).toContain('## Review checklist');

    const csv = exportImpactCsv(result);
    expect(csv.split('\n')[0]).toContain('Group,Label,Detail,Kind,Direction,Hop');

    const parsed = JSON.parse(exportImpactJson(result)) as {
      counts: { total: number };
      items: unknown[];
      summary: { gapCount: number };
    };
    expect(parsed.counts.total).toBe(result.totalCount);
    expect(parsed.items).toHaveLength(result.totalCount);
    expect(parsed.summary.gapCount).toBe(result.summary.gapCount);
  });

  it('neutralizes spreadsheet formulas and Markdown/HTML in exports', () => {
    const hostile = structuredClone(demoInventory);
    const dlo = hostile.dlos.find((entry) => entry.apiName === 'Account_DLO__dll')!;
    dlo.label = '=SUM(A1:A9) | <b>bold</b> [click](https://evil.example/phish) ![img](https://evil.example/x.png) `code`';
    const result = analyzeImpact(hostile, resolveImpactTarget(hostile, 'dlo:Account_DLO__dll')!, {
      direction: 'downstream',
    });

    const csv = exportImpactCsv(result);
    expect(csv).toContain("'=SUM(A1:A9)");
    // No cell may begin with a raw formula character.
    expect(csv).not.toMatch(/(^|,)=SUM\(/m);

    const markdown = exportImpactMarkdown(result);
    expect(markdown).not.toContain('<b>bold</b>');
    expect(markdown).toContain('\\|');
    // Markdown link/image/code syntax from org labels is escaped, not live.
    expect(markdown).not.toContain('[click](https://evil.example/phish)');
    expect(markdown).not.toContain('![img](https://evil.example/x.png)');
    expect(markdown).toContain('\\[click\\]');
    expect(markdown).not.toContain('`code`');
  });

  it('anchors a gap at its closest reach across both directional walks', () => {
    const cyclic = cyclicInventory();
    const result = analyzeImpact(cyclic, resolveImpactTarget(cyclic, 'dlo:Account_DLO__dll')!, {
      direction: 'both',
      depth: 'all',
    });
    // X is reached 3 hops downstream and 1 hop upstream; the gap must
    // report the upstream reach, not the first (downstream) one.
    const gap = result.items.find((item) =>
      item.group === 'gaps' && item.label.includes('Missing_DMO__dlm'));
    expect(gap).toBeDefined();
    expect(gap!.direction).toBe('upstream');
    expect(gap!.hop).toBe(1);
    // Both directional items for X still exist.
    expect(result.items.some((item) => item.kind === 'external' && item.direction === 'downstream' && item.hop === 3)).toBe(true);
    expect(result.items.some((item) => item.kind === 'external' && item.direction === 'upstream' && item.hop === 1)).toBe(true);
  });

  it('does not sever traversal when items are filtered by group', () => {
    const cyclic = cyclicInventory();
    const objectsOnly = analyzeImpact(cyclic, resolveImpactTarget(cyclic, 'dlo:Account_DLO__dll')!, {
      direction: 'downstream',
      depth: 'all',
      groups: ['objects'],
    });
    // Contact DMO is two hops away: the mapping and relationship edge
    // items between the target and it are filtered out, but the object
    // item beyond them remains because filtering is post-traversal.
    expect(objectsOnly.items.some((item) =>
      item.id === 'dmo:Contact_DMO__dlm' && item.hop === 2)).toBe(true);
    expect(objectsOnly.items.every((item) => item.group === 'objects')).toBe(true);
    // Scope counts still report the filtered-out groups.
    expect(objectsOnly.summary.scope.byGroup.mappings).toBeGreaterThan(0);
    expect(objectsOnly.summary.byGroup.mappings).toBe(0);
  });

  it('never claims no dependencies when filters exclude every reached item', () => {
    const result = analyzeImpact(demoInventory, target('dlo:Account_DLO__dll'), {
      direction: 'downstream',
      depth: 'all',
      query: 'zzz-no-such-item',
    });
    expect(result.totalCount).toBe(0);
    expect(result.summary.visitedNodeCount).toBeGreaterThan(0);
    expect(result.filters.query).toBe('zzz-no-such-item');

    const checklist = impactReviewChecklist(result);
    expect(checklist.some((line) => line.includes('active filters'))).toBe(true);
    expect(checklist.some((line) => line.includes('No grounded dependencies were found'))).toBe(false);

    const text = exportImpactText(result);
    expect(text).toContain('Filters: search: "zzz-no-such-item"');
    expect(text).toContain('active filters');
    expect(text).not.toContain('No grounded dependencies found in the current snapshot');

    const markdown = exportImpactMarkdown(result);
    expect(markdown).toContain('Filters: search:');
    expect(markdown).not.toContain('No grounded dependencies found in the current snapshot');

    const parsed = JSON.parse(exportImpactJson(result)) as { filters: { query: string } };
    expect(parsed.filters.query).toBe('zzz-no-such-item');
  });

  it('discloses grounding filters in reports that hide gaps', () => {
    const broken = structuredClone(demoInventory);
    broken.mappings.find((entry) => entry.apiName === 'Account_MAP__dlm')!.targetObject = 'Missing_DMO__dlm';
    const result = analyzeImpact(broken, resolveImpactTarget(broken, 'dlo:Account_DLO__dll')!, {
      direction: 'downstream',
      confidences: ['source'],
    });
    expect(result.items.every((item) => item.confidence === 'source')).toBe(true);
    expect(result.gaps.length).toBeGreaterThan(0);
    expect(result.summary.gapCount).toBe(0);
    expect(describeImpactFilters(result)).toBe('grounding: Named in metadata');

    const text = exportImpactText(result);
    expect(text).toContain('Filters: grounding: Named in metadata');
    expect(text).not.toContain('missing-reference gap');
  });

  it('counts distinct exact edges represented in kept paths', () => {
    // With only object items kept, the exact mapping edge is not displayed
    // as its own item, but the downstream object chain still represents it.
    const result = analyzeImpact(demoInventory, target('field:dlo:Account_DLO__dll:Industry'), {
      direction: 'downstream',
      depth: 'all',
      groups: ['objects'],
    });
    expect(result.items.length).toBeGreaterThan(0);
    expect(result.exactFieldMatchCount).toBe(1);
  });

  it('dedupes inferred links and flags partial snapshots in the checklist', () => {
    const relationship = analyzeImpact(demoInventory, target('relationship:order-account'), {
      direction: 'both',
      depth: 'direct',
    });
    const checklist = impactReviewChecklist(relationship);
    expect(checklist.some((line) => line.startsWith('Verify 1 inferred or derived link'))).toBe(true);

    const incomplete = structuredClone(demoInventory);
    incomplete.capabilities.find((entry) => entry.family === 'segments')!.status = 'error';
    const partial = analyzeImpact(incomplete, resolveImpactTarget(incomplete, 'dmo:Account_DMO__dlm')!, {
      direction: 'downstream',
      depth: 'all',
    });
    expect(impactReviewChecklist(partial).some((line) => line.includes('Treat this result as partial'))).toBe(true);
  });

  it('flattens newlines in plain-text exports so labels cannot forge lines', () => {
    const hostile = structuredClone(demoInventory);
    hostile.dlos.find((entry) => entry.apiName === 'Account_DLO__dll')!.label =
      'Account DLO\nForged checklist line\n- [downstream · 1 hop] Fake item';
    const result = analyzeImpact(hostile, resolveImpactTarget(hostile, 'dlo:Account_DLO__dll')!, {
      direction: 'downstream',
    });
    const text = exportImpactText(result);
    const lines = text.split('\n');
    expect(lines.some((line) => line.startsWith('Forged checklist line'))).toBe(false);
    expect(lines.some((line) => line.startsWith('- [downstream · 1 hop] Fake item'))).toBe(false);
    expect(text).toContain('Account DLO Forged checklist line');
  });

  it('ignores data-spaces-only progress for completeness but honors required families', () => {
    const spacesPending = structuredClone(demoInventory);
    spacesPending.progress = {
      sessionId: 'session-1',
      generation: 'generation-1',
      state: 'complete',
      loaded: 2,
      total: null,
      families: [{
        family: 'data-spaces',
        status: 'partial',
        loaded: 1,
        total: null,
        pagesFetched: 1,
        hasMore: true,
        error: null,
        errorStatus: null,
      }],
      message: 'Loading metadata in small batches.',
    };
    expect(impactSnapshotComplete(spacesPending)).toBe(true);
    expect(impactIncompleteFamilies(spacesPending)).toEqual([]);

    const segmentsPending = structuredClone(spacesPending);
    segmentsPending.progress!.families = [{
      family: 'segments',
      status: 'partial',
      loaded: 1,
      total: null,
      pagesFetched: 1,
      hasMore: true,
      error: null,
      errorStatus: null,
    }];
    expect(impactSnapshotComplete(segmentsPending)).toBe(false);
    expect(impactIncompleteFamilies(segmentsPending)).toEqual(['segments']);
    expect(impactSnapshotSettled(segmentsPending)).toBe(false);
  });

  it('keeps every incoming mapping into a converged downstream node', () => {
    // Diamond A→B→D and A→C→D: D is first reached via B, but the C→D
    // mapping is a distinct dependency a reviewer must still see.
    const inv = structuredClone(demoInventory);
    const dlo = inv.dlos[0]!;
    inv.dlos = (['A__dll', 'B__dll', 'C__dll', 'D__dll'] as const).map((apiName) => ({ ...dlo, apiName, label: apiName }));
    inv.dmos = [];
    inv.dataStreams = [];
    inv.dataTransforms = [];
    inv.calculatedInsights = [];
    inv.segments = [];
    inv.activations = [];
    inv.activationTargets = [];
    inv.identityResolutions = [];
    inv.dataGraphs = [];
    inv.dataActions = [];
    inv.dataActionTargets = [];
    inv.relationships = [];
    const map = inv.mappings[0]!;
    inv.mappings = ([
      ['M1', 'A__dll', 'B__dll'],
      ['M2', 'A__dll', 'C__dll'],
      ['M3', 'B__dll', 'D__dll'],
      ['M4', 'C__dll', 'D__dll'],
    ] as const).map(([apiName, sourceObject, targetObject]) => ({
      ...map, apiName, sourceObject, targetObject, fieldMappings: [],
    }));
    const resolved = resolveImpactTarget(inv, 'dlo:A__dll')!;
    const result = analyzeImpact(inv, resolved, { direction: 'downstream', depth: 'all' });
    const mappingIds = result.items.filter((item) => item.group === 'mappings').map((item) => item.id).sort();
    expect(mappingIds).toEqual(['mapping:M1', 'mapping:M2', 'mapping:M3', 'mapping:M4']);
    // D itself stays a single item even though two paths reach it.
    expect(result.items.filter((item) => item.id === 'dlo:D__dll')).toHaveLength(1);
  });

  it('treats a permanently failed family as settled but not complete', () => {
    const failed = structuredClone(demoInventory);
    failed.capabilities.find((entry) => entry.family === 'segments')!.status = 'unsupported';
    expect(impactSnapshotComplete(failed)).toBe(false);
    expect(impactSnapshotSettled(failed)).toBe(true);
  });
});
