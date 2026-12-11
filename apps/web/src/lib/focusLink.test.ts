import { describe, expect, it } from 'vitest';
import type { LineageEdge, LineageNode } from '@dcat/exporters';
import type { ImpactItem } from '@dcat/exporters';
import type { DataMapping } from '@dcat/core';
import {
  decodeFocus,
  encodeFocus,
  familiesForFocusKind,
  focusForImpactItem,
  focusForLineageEdge,
  focusForLineageNode,
  lineageFocusForImpactItem,
  mappingFocusKey,
  pageForFocus,
} from './focusLink.ts';

describe('mapping focus keys', () => {
  const mapping = (fieldMappings: DataMapping['fieldMappings']): DataMapping => ({
    apiName: null,
    sourceObject: 'Account_DLO__dll',
    targetObject: 'Account_DMO__dlm',
    fieldMappings,
    status: null,
    dataSpace: 'default',
    provenance: { sourceEndpoint: '/x', retrievedAt: '2026-01-01T00:00:00.000Z', confidence: 'source', orgId: '00D', orgAlias: 'test', apiVersion: '65.0' },
  } as DataMapping);

  it('distinguishes unnamed mappings that share endpoints but differ in fields', () => {
    const first = mappingFocusKey(mapping([{ sourceField: 'Id', targetField: 'Id', transformation: null }]));
    const second = mappingFocusKey(mapping([{ sourceField: 'Name', targetField: 'Name', transformation: null }]));
    expect(first).not.toBe(second);
    expect(first).toContain('Account_DLO__dll:Account_DMO__dlm');
  });

  it('keeps the plain API name for named mappings', () => {
    const named = { ...mapping([]), apiName: 'Account_Map' };
    expect(mappingFocusKey(named)).toBe('Account_Map');
  });
});

const node = (partial: Partial<LineageNode>): LineageNode => ({
  id: 'segment:X', kind: 'segment', apiName: 'X', label: 'X', subtitle: '', dataSpace: null,
  status: null, provenance: null, unresolved: false, expectedKind: null, degree: 0, entity: null,
  ...partial,
});

const edge = (partial: Partial<LineageEdge>): LineageEdge => ({
  id: 'segment-source:X:Y', kind: 'segment-source', source: '', target: '', label: '', detail: '',
  confidence: 'source', relationshipCertainty: null, cardinality: null, fieldLinks: [], provenance: null,
  ...partial,
});

const impactItem = (partial: Partial<ImpactItem>): ImpactItem => ({
  id: 'segment:X', kind: 'segment', group: 'audiences', label: 'X', subtitle: '', direction: 'downstream',
  hop: 1, confidence: 'source', certainty: null, cardinality: null, why: '', steps: [],
  explorer: 'audiences', dataSpace: null, gapId: null,
  ...partial,
});

describe('focus links for deferred families', () => {
  it('round-trips every new focus kind and routes them to the audiences page', () => {
    for (const kind of [
      'insight', 'segment', 'activation', 'activation-target', 'identity-resolution',
      'data-graph', 'data-action', 'data-action-target',
    ] as const) {
      const focus = { kind, apiName: 'Some_Name' };
      expect(decodeFocus(encodeFocus(focus))).toEqual(focus);
      expect(pageForFocus(focus)).toBe('audiences');
    }
    const spaceFocus = { kind: 'data-space' as const, apiName: 'sales_space' };
    expect(decodeFocus(encodeFocus(spaceFocus))).toEqual(spaceFocus);
    expect(pageForFocus(spaceFocus)).toBe('data-spaces');
    expect(familiesForFocusKind('data-space')).toEqual(['data-spaces']);
    expect(familiesForFocusKind('segment')).toEqual(['segments']);
    expect(familiesForFocusKind('data-action-target')).toEqual(['data-action-targets']);
    expect(familiesForFocusKind('insight')).toEqual(['calculated-insights']);
  });

  it('maps lineage nodes and edges to their owning records', () => {
    expect(focusForLineageNode(node({ kind: 'segment', apiName: 'Engaged_Accounts_Segment' })))
      .toEqual({ kind: 'segment', apiName: 'Engaged_Accounts_Segment' });
    expect(focusForLineageNode(node({ kind: 'dataaction', apiName: 'Order_Alert_Action' })))
      .toEqual({ kind: 'data-action', apiName: 'Order_Alert_Action' });
    expect(focusForLineageNode(node({ kind: 'identity', apiName: 'rs-001' })))
      .toEqual({ kind: 'identity-resolution', apiName: 'rs-001' });
    expect(focusForLineageNode(node({ kind: 'external' }))).toBeNull();

    expect(focusForLineageEdge(edge({ id: 'segment-source:Engaged_Accounts_Segment:Account_DMO__dlm' })))
      .toEqual({ kind: 'segment', apiName: 'Engaged_Accounts_Segment' });
    expect(focusForLineageEdge(edge({ id: 'activation-target:Engagement_Email_Activation:Email Marketing Target' })))
      .toEqual({ kind: 'activation', apiName: 'Engagement_Email_Activation' });
    expect(focusForLineageEdge(edge({ id: 'identity-output:rs-001:Unified_DMO__dlm' })))
      .toEqual({ kind: 'identity-resolution', apiName: 'rs-001' });
    expect(focusForLineageEdge(edge({ id: 'action-target:Order_Alert_Action:Missing_Target' })))
      .toEqual({ kind: 'data-action', apiName: 'Order_Alert_Action' });
  });

  it('disambiguates duplicate stream names on ingestion edges by target or connector', () => {
    expect(focusForLineageEdge(edge({
      id: 'ingest:Accounts_Stream:Order_Home__dll', kind: 'ingestion', source: 'stream:Accounts_Stream', target: 'dlo:Order_Home__dll',
    }))).toEqual({ kind: 'stream', apiName: 'Accounts_Stream||Order_Home__dll' });
    expect(focusForLineageEdge(edge({
      id: 'ingest:Accounts_Stream:source', kind: 'ingestion', source: 'connector:OtherConnector', target: 'stream:Accounts_Stream',
    }))).toEqual({ kind: 'stream', apiName: 'Accounts_Stream|OtherConnector|' });
    expect(focusForImpactItem(impactItem({
      id: 'ingest:Accounts_Stream:Order_Home__dll', kind: 'stream', explorer: 'data-streams',
    }))).toEqual({ kind: 'stream', apiName: 'Accounts_Stream||Order_Home__dll' });
  });

  it('maps impact items in the audiences explorer to records and lineage steps', () => {
    expect(focusForImpactItem(impactItem({ id: 'segment:Engaged_Accounts_Segment' })))
      .toEqual({ kind: 'segment', apiName: 'Engaged_Accounts_Segment' });
    expect(focusForImpactItem(impactItem({ id: 'action-target:Order_Alert_Action:Missing_Target', kind: 'external' })))
      .toEqual({ kind: 'data-action', apiName: 'Order_Alert_Action' });
    expect(focusForImpactItem(impactItem({ id: 'graph:Account_Engagement_Graph', kind: 'graph', group: 'profiles' })))
      .toEqual({ kind: 'data-graph', apiName: 'Account_Engagement_Graph' });
    expect(lineageFocusForImpactItem(impactItem({ id: 'identity:rs-001', kind: 'identity' })))
      .toEqual({ kind: 'lineage-node', apiName: 'identity:rs-001' });
    expect(lineageFocusForImpactItem(impactItem({ id: 'insight-input:Account_Engagement_Score:Account_DMO__dlm', kind: 'insight', explorer: 'lineage' })))
      .toEqual({ kind: 'lineage-edge', apiName: 'insight-input:Account_Engagement_Score:Account_DMO__dlm' });
  });
});
