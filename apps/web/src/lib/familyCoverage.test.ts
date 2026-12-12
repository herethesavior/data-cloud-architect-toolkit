// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  RESOURCE_FAMILIES,
  chunkInventorySnapshot,
  relayOperationSchema,
  type InventorySnapshot,
  type ResourceFamily,
} from '@dcat/core';
import { DATA360_ENDPOINT_REGISTRY } from '@dcat/data360-api';
import { demoInventory } from '@dcat/test-fixtures';
import { buildCommandResults, type CommandResultKind } from './commandSearch.ts';
import { mergeInventorySnapshot } from './inventoryMerge.ts';
import { HelpPage } from '../pages/HelpPage.tsx';
import { scopeInventorySnapshot } from './refreshScope.ts';
import { discoveryStages, humanizeResource } from './resourceStatus.ts';
import {
  buildDataActionTargetSpaceMap,
  dataSpaceOptions,
  mappingDataSpace,
  spaceByObjectApiName,
} from './dataSpaceFilter.ts';
import { streamDataSpace } from './streamDetail.ts';

/**
 * Every family must be wired into every place below. The maps in this file are
 * the expectations: adding a family to RESOURCE_FAMILIES without adding its
 * entries here (and wiring the named places) fails this guard by name.
 */
const FAMILY_FIELDS = {
  'data-spaces': 'dataSpaces',
  dlos: 'dlos',
  dmos: 'dmos',
  mappings: 'mappings',
  'data-streams': 'dataStreams',
  'data-transforms': 'dataTransforms',
  'calculated-insights': 'calculatedInsights',
  segments: 'segments',
  activations: 'activations',
  'activation-targets': 'activationTargets',
  'identity-resolutions': 'identityResolutions',
  'data-graphs': 'dataGraphs',
  'data-actions': 'dataActions',
  'data-action-targets': 'dataActionTargets',
} as const satisfies Record<ResourceFamily, keyof InventorySnapshot>;

const COMMAND_KINDS = {
  'data-spaces': 'data-space',
  dlos: 'dlo',
  dmos: 'dmo',
  mappings: 'mapping',
  'data-streams': 'stream',
  'data-transforms': 'transform',
  'calculated-insights': 'insight',
  segments: 'segment',
  activations: 'activation',
  'activation-targets': 'activation-target',
  'identity-resolutions': 'identity-resolution',
  'data-graphs': 'data-graph',
  'data-actions': 'data-action',
  'data-action-targets': 'data-action-target',
} as const satisfies Record<ResourceFamily, CommandResultKind>;

const GLOSSARY_TERMS = {
  'data-spaces': 'Data Space',
  dlos: 'Data Lake Object (DLO)',
  dmos: 'Data Model Object (DMO)',
  mappings: 'Mapping',
  'data-streams': 'Data Stream',
  'data-transforms': 'Data Transform',
  'calculated-insights': 'Calculated Insight',
  segments: 'Segment',
  activations: 'Activation',
  'activation-targets': 'Activation Target',
  'identity-resolutions': 'Identity Resolution',
  'data-graphs': 'Data Graph',
  'data-actions': 'Data Action',
  'data-action-targets': 'Data Action Target',
} as const satisfies Record<ResourceFamily, string>;

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
});

describe('family coverage guard', () => {
  it('wires every RESOURCE_FAMILIES entry into registry, relay, chunks, merge, refresh, status, demo, search, and Help', async () => {
    const failures: string[] = [];
    const check = (family: ResourceFamily, place: string, ok: boolean) => {
      if (!ok) failures.push(`${family}: missing from ${place}`);
    };

    const stageDetails = discoveryStages(demoInventory).map((stage) => stage.detail).join(' ');
    const commandResults = buildCommandResults(demoInventory);
    const chunks = chunkInventorySnapshot(demoInventory, 4_096);

    for (const family of RESOURCE_FAMILIES) {
      expect(FAMILY_FIELDS[family], `${family}: add a coverage expectation`).toBeTypeOf('string');
      const field = FAMILY_FIELDS[family];
      const demoRows = demoInventory[field] as readonly unknown[];
      const otherFamily = RESOURCE_FAMILIES.find((entry) => entry !== family)!;

      const endpoint = DATA360_ENDPOINT_REGISTRY[family];
      check(family, 'endpoint registry (DATA360_ENDPOINT_REGISTRY)', typeof endpoint === 'string' && /^\/ssot\/[a-z-]+(\/[a-z-]+)?$/.test(endpoint));

      const relayParsed = relayOperationSchema.safeParse({
        operation: 'inventory.start',
        alias: 'demo-uat',
        families: [family],
      });
      check(family, 'relay operation schema (inventory.start families)', relayParsed.success);

      const chunkedRows = chunks.reduce((sum, chunk) => sum + ((chunk[field] as readonly unknown[] | undefined)?.length ?? 0), 0);
      check(family, 'inventoryChunks family map', chunkedRows === demoRows.length);

      const merged = mergeInventorySnapshot(
        { ...demoInventory, [field]: [] } as InventorySnapshot,
        demoInventory,
      );
      check(family, 'inventoryMerge family->array map', (merged[field] as readonly unknown[]).length === demoRows.length);

      const kept = scopeInventorySnapshot(demoInventory, [family]);
      const scopedOut = scopeInventorySnapshot(demoInventory, [otherFamily]);
      check(
        family,
        'refreshScope family map',
        (kept[field] as readonly unknown[]).length === demoRows.length
          && (scopedOut[field] as readonly unknown[]).length === 0,
      );

      check(family, 'resourceStatus stage group', stageDetails.includes(humanizeResource(family)));

      const capability = demoInventory.capabilities.find((entry) => entry.family === family);
      check(family, 'demo capabilities', capability !== undefined && capability.itemCount === demoRows.length);
      check(family, 'demo array (non-empty)', demoRows.length > 0);

      const expectedKind = COMMAND_KINDS[family];
      check(
        family,
        'commandSearch result',
        commandResults.some((result) => result.kind === expectedKind),
      );

      check(family, 'Help glossary entry', GLOSSARY_TERMS[family].length > 0);
    }

    expect(failures).toEqual([]);

    // Glossary terms render only on the Glossary tab; check them in one render.
    const user = userEvent.setup();
    render(createElement(HelpPage, { onNavigate: () => undefined }));
    await user.click(screen.getByRole('tab', { name: 'Glossary' }));
    const glossaryFailures = RESOURCE_FAMILIES.filter(
      (family) => !screen.queryByText(GLOSSARY_TERMS[family]),
    ).map((family) => `${family}: missing Help glossary term '${GLOSSARY_TERMS[family]}'`);
    expect(glossaryFailures).toEqual([]);
  });

  it('keeps a derivable demo Data Space in every family that filters by one', () => {
    const dmoSpaces = spaceByObjectApiName(demoInventory.dmos);
    const dloSpaces = spaceByObjectApiName(demoInventory.dlos);
    const targetSpaces = buildDataActionTargetSpaceMap(demoInventory);
    const spacesPerFamily: Record<ResourceFamily, Array<string | null>> = {
      'data-spaces': demoInventory.dataSpaces.map((space) => space.apiName),
      dlos: demoInventory.dlos.map((object) => object.dataSpace ?? null),
      dmos: demoInventory.dmos.map((object) => object.dataSpace ?? null),
      mappings: demoInventory.mappings.map((mapping) => mappingDataSpace(mapping, dmoSpaces, dloSpaces)),
      'data-streams': demoInventory.dataStreams.map((stream) => streamDataSpace(demoInventory, stream)),
      'data-transforms': demoInventory.dataTransforms.map((transform) => transform.dataSpace ?? null),
      'calculated-insights': demoInventory.calculatedInsights.map((insight) => insight.dataSpace ?? null),
      segments: demoInventory.segments.map((segment) => segment.dataSpace ?? null),
      activations: demoInventory.activations.map((activation) => activation.dataSpaceName ?? null),
      'activation-targets': demoInventory.activationTargets.map((target) => target.dataSpaceName ?? null),
      'identity-resolutions': demoInventory.identityResolutions.map((ruleset) => ruleset.dataSpaceName ?? null),
      'data-graphs': demoInventory.dataGraphs.map((graph) => graph.dataspaceName ?? null),
      'data-actions': demoInventory.dataActions.map((action) => action.dataSpace ?? null),
      'data-action-targets': demoInventory.dataActionTargets.map(
        (target) => targetSpaces.get(target.apiName.trim().toLowerCase())?.[0] ?? null,
      ),
    };
    for (const family of RESOURCE_FAMILIES) {
      const attributed = spacesPerFamily[family].filter(Boolean);
      expect(attributed.length, `${family}: demo rows must carry a derivable Data Space`).toBeGreaterThan(0);
    }
    expect(dataSpaceOptions(demoInventory)).toEqual(['default', 'sales_space']);
  });
});
