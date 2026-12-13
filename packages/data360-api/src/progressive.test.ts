import { describe, expect, it, vi } from 'vitest';
import {
  activationsJson,
  activationTargetsJson,
  calculatedInsightsJson,
  connectorCatalogJson,
  connectorConnectionsJson,
  dataActionsJson,
  dataActionTargetsJson,
  dataGraphsJson,
  dataSpacesJson,
  dataStreamsJson,
  dataTransformsJson,
  demoOrgs,
  dmoRelationshipsJson,
  dmosJson,
  dmosOffsetPage2Json,
  identityResolutionsJson,
  mappingNotFoundOutput,
  mappingsJson,
  segmentsJson,
  versionsJson,
} from '@dcat/test-fixtures';
import type { DiscoveryProgress } from '@dcat/core';
import { CliError } from '@dcat/salesforce-cli';
import type { RestClient } from './discover.ts';
import {
  buildConnectorCatalogPath,
  buildConnectorConnectionsPath,
  buildDataTransformPath,
  buildDmoPath,
  buildDmoRelationshipsPath,
  buildExpectedCountPath,
  buildFamilyPath,
  buildActivationPath,
  buildActivationTargetPath,
  buildDataActionPath,
  buildDataActionTargetPath,
  buildDataGraphMetadataPath,
  buildIdentityResolutionPath,
  buildMappingPath,
  buildSegmentPath,
} from './endpoints.ts';
import {
  advanceProgressiveDiscovery,
  createProgressiveDiscovery,
  discoveryProgress,
  initializeProgressiveDiscovery,
  interruptProgressiveDiscovery,
  interruptProgressiveFamilies,
  isProgressiveDiscoveryActive,
  progressiveSnapshot,
  restartProgressiveDiscovery,
  resumeProgressiveDiscovery,
  withPageRetry,
} from './progressive.ts';

const org = demoOrgs[0]!;
const base = 'services/data/v65.0/ssot';
const dloPath = `${base}/data-lake-objects?limit=20`;
const dmoPath = `${base}/data-model-objects?limit=25&offset=0`;
const transformPath = buildFamilyPath('data-transforms', '65.0');
const dmoNames = ['Account_DMO__dlm', 'Contact_DMO__dlm', 'Order_DMO__dlm'];
const dmoSpaces: Record<string, string> = {
  Account_DMO__dlm: 'default',
  Contact_DMO__dlm: 'default',
  Order_DMO__dlm: 'sales_space',
};

const retry = {
  maxAttempts: 3,
  baseDelayMs: 1,
  maxDelayMs: 1,
  sleep: async () => {},
  random: () => 0,
};

interface FakeCli extends RestClient {
  calls: string[];
  failures: Record<string, number>;
  errors: Record<string, string>;
}

function pagedDlos(total = 200, perPage = 10): Record<string, string> {
  const pages: Record<string, string> = {};
  const pageCount = total / perPage;
  for (let page = 0; page < pageCount; page += 1) {
    const path = page === 0 ? dloPath : `${dloPath}&pageToken=${page + 1}`;
    const records = Array.from({ length: perPage }, (_, index) => ({
      apiName: `DLO_${String(page * perPage + index).padStart(3, '0')}__dll`,
      fields: [],
    }));
    const nextToken = page < pageCount - 1 ? String(page + 2) : null;
    pages[path] = JSON.stringify({
      records,
      pagination: { ...(nextToken ? { pageToken: nextToken } : {}), total },
    });
  }
  return pages;
}

function pagedTransforms(total = 22, perPage = 20, compact = false): Record<string, string> {
  const pages: Record<string, string> = {};
  for (let offset = 0; offset < total; offset += perPage) {
    const path = buildDataTransformPath('65.0', offset, compact);
    const records = Array.from({ length: Math.min(perPage, total - offset) }, (_, index) => ({
      apiName: `Transform_${String(offset + index + 1).padStart(3, '0')}`,
      label: `Transform ${offset + index + 1}`,
      type: 'BATCH',
    }));
    pages[path] = JSON.stringify({ dataTransforms: records, totalSize: total });
  }
  return pages;
}

function fakeCli(
  overrides: Record<string, string> = {},
  failures: Record<string, number> = {},
  errors: Record<string, string> = {},
  thrown: Record<string, unknown> = {},
): FakeCli {
  const calls: string[] = [];
  const attempts = new Map<string, number>();
  const countFixtures = {
    'data-spaces': dataSpacesJson,
    dlos: pagedDlos()[dloPath]!,
    'data-streams': dataStreamsJson,
    'data-transforms': dataTransformsJson,
    'calculated-insights': calculatedInsightsJson,
  } as const;

  const countPaths = Object.fromEntries(Object.entries(countFixtures).map(([family, response]) => [
    buildExpectedCountPath(family as keyof typeof countFixtures, '65.0')!,
    response,
  ]));
  const paths: Record<string, string> = {
    'services/data/': versionsJson,
    [`${base}/data-spaces?limit=100`]: dataSpacesJson,
    [dloPath]: pagedDlos()[dloPath]!,
    ...pagedDlos(),
    [dmoPath]: dmosJson,
    [`${base}/data-streams?limit=10`]: dataStreamsJson,
    [buildConnectorCatalogPath('65.0')]: connectorCatalogJson,
    [buildConnectorConnectionsPath('65.0', 'SalesforceDotCom')]: connectorConnectionsJson,
    [transformPath]: dataTransformsJson,
    [`${base}/calculated-insights?batchSize=50&offset=0`]: calculatedInsightsJson,
    [buildSegmentPath('65.0', 'default')]: segmentsJson,
    [buildSegmentPath('65.0', 'sales_space')]: JSON.stringify({ segments: [], totalSize: 0, batchSize: 50, offset: 0 }),
    [buildActivationPath('65.0', null)]: activationsJson,
    [buildActivationPath('65.0', 'sales_space')]: activationsJson,
    [buildActivationTargetPath('65.0')]: activationTargetsJson,
    [buildIdentityResolutionPath('65.0', null)]: identityResolutionsJson,
    [buildIdentityResolutionPath('65.0', 'sales_space')]: identityResolutionsJson,
    [buildDataGraphMetadataPath('65.0', 'default')]: dataGraphsJson,
    [buildDataGraphMetadataPath('65.0', 'sales_space')]: JSON.stringify({ dataGraphMetadata: [] }),
    [buildDataActionPath('65.0', 'default')]: dataActionsJson,
    [buildDataActionPath('65.0', 'sales_space')]: JSON.stringify({ dataActions: [] }),
    [buildDataActionTargetPath('65.0')]: dataActionTargetsJson,
    ...countPaths,
    ...Object.fromEntries(dmoNames.map((name) => [
      buildMappingPath(name, '65.0', dmoSpaces[name]), mappingsJson,
    ])),
    ...overrides,
  };
  return {
    calls,
    failures,
    errors,
    restGet: async (_alias, path) => {
      calls.push(path);
      const count = (attempts.get(path) ?? 0) + 1;
      attempts.set(path, count);
      if (path in thrown) throw thrown[path];
      if (errors[path]) {
        throw new CliError('COMMAND_FAILED', errors[path]!);
      }
      if ((failures[path] ?? 0) >= count) {
        throw new CliError('COMMAND_FAILED', 'ERROR: 500 Server Error');
      }
      const value = paths[path];
      if (value === undefined && path.includes('/relationships?')) return '';
      if (value === undefined) throw new Error(`Unexpected REST path: ${path}`);
      return value;
    },
  };
}

async function drain(state: Awaited<ReturnType<typeof createProgressiveDiscovery>>): Promise<void> {
  for (let batch = 0; batch < 500 && isProgressiveDiscoveryActive(state); batch += 1) {
    await advanceProgressiveDiscovery(state);
  }
}

describe('progressive discovery', () => {
  it('returns a fast first batch, then progressively loads 200 DLOs across pages', async () => {
    const cli = fakeCli();
    const state = await createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    const first = progressiveSnapshot(state);

    expect(first.dlos).toHaveLength(10);
    expect(first.progress?.state).toBe('running');
    expect(first.progress?.families.find((family) => family.family === 'dlos')).toMatchObject({
      loaded: 10,
      total: 200,
      hasMore: true,
      status: 'partial',
    });
    expect(cli.calls.filter((path) => path === dloPath || path.startsWith(`${dloPath}&pageToken`))).toHaveLength(1);

    await drain(state);
    const complete = progressiveSnapshot(state);

    expect(complete.dlos).toHaveLength(200);
    expect(new Set(complete.dlos.map((dlo) => dlo.apiName)).size).toBe(200);
    expect(complete.progress?.state).toBe('complete');
    expect(complete.progress?.loaded).toBeGreaterThanOrEqual(200);
    expect(complete.capabilities.find((capability) => capability.family === 'dlos')).toMatchObject({
      status: 'available',
      itemCount: 200,
    });
    expect(cli.calls.filter((path) => path === dloPath || path.startsWith(`${dloPath}&pageToken`))).toHaveLength(20);
  });

  it('fetches active families concurrently and still commits them in page order', async () => {
    const baseCli = fakeCli();
    let inFlight = 0;
    let maxInFlight = 0;
    const cli: RestClient = {
      restGet: async (alias, path) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return baseCli.restGet(alias, path);
      },
    };
    const state = await createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    await drain(state);
    const snapshot = progressiveSnapshot(state);

    // The first advance puts one page per active family in flight together.
    expect(maxInFlight).toBeGreaterThan(1);
    expect(snapshot.dlos.map((dlo) => dlo.apiName)).toEqual(
      Array.from({ length: 200 }, (_, index) => `DLO_${String(index).padStart(3, '0')}__dll`),
    );
    expect(snapshot.dmos.map((dmo) => dmo.apiName)).toEqual(dmoNames);
    expect(snapshot.progress?.state).toBe('complete');
  });

  it('finishes a 350-DMO org and all of its mappings in small batches', async () => {
    const total = 350;
    const names = Array.from({ length: total }, (_, index) => `Dmo_${String(index).padStart(3, '0')}__dlm`);
    const dmoPages: Record<string, string> = {};
    for (let offset = 0; offset < total; offset += 10) {
      const records = names.slice(offset, offset + 10).map((apiName) => ({
        apiName,
        label: apiName,
        isCustom: true,
        dataSpace: 'default',
      }));
      dmoPages[buildDmoPath('65.0', offset)] = JSON.stringify({ records, totalSize: total });
    }
    dmoPages[buildDmoPath('65.0', total)] = JSON.stringify({
      records: [],
      totalSize: total,
      hasMore: false,
    });
    const mappingPages = Object.fromEntries(names.map((name, index) => [
      buildMappingPath(name, '65.0', 'default'),
      JSON.stringify({
        records: [{
          apiName: `Map_${String(index).padStart(3, '0')}`,
          sourceObject: `Dlo_${String(index).padStart(3, '0')}__dll`,
          targetObject: name,
          fieldMappings: [{ sourceField: 'Id', targetField: 'Id' }],
        }],
      }),
    ]));
    const cli = fakeCli({ ...dmoPages, ...mappingPages });
    const snapshots: DiscoveryProgress[] = [];

    const state = await createProgressiveDiscovery({
      cli,
      alias: org.alias,
      org,
      retry,
      apiVersionSelection: { mode: 'latest' },
    });
    for (let batch = 0; batch < 500 && isProgressiveDiscoveryActive(state); batch += 1) {
      await advanceProgressiveDiscovery(state, {
        onProgress: (current) => snapshots.push(discoveryProgress(current)),
      });
    }

    const mappingPhase = snapshots.find((progress) => progress.state === 'running'
      && progress.families.find((family) => family.family === 'mappings')?.activity?.total === total);
    expect(mappingPhase).toBeDefined();
    expect(mappingPhase!.families.find((family) => family.family === 'mappings')?.activity)
      .toMatchObject({ completed: expect.any(Number), pending: expect.any(Number), failed: 0, total: total });

    const snapshot = progressiveSnapshot(state);
    expect(snapshot.progress?.state).toBe('complete');
    expect(snapshot.dmos).toHaveLength(total);
    expect(snapshot.mappings).toHaveLength(total);
    expect(snapshot.warnings.some((warning) => warning.code === 'DISCOVERY_DEADLINE')).toBe(false);
    expect(state.mappings.tasks.every((task) => task.done && !task.failed)).toBe(true);
  });

  it('reports relationship lookups while the DMO row count stays static', async () => {
    const mappingErrors = Object.fromEntries(dmoNames.map((name) => [
      buildMappingPath(name, '65.0', dmoSpaces[name]!), mappingNotFoundOutput,
    ]));
    const cli = fakeCli({}, {}, mappingErrors);
    const snapshots: DiscoveryProgress[] = [];
    const state = await createProgressiveDiscovery({
      cli,
      alias: org.alias,
      org,
      retry,
      apiVersionSelection: { mode: 'latest' },
    });

    let checkedUnknownTotal = false;
    for (let batch = 0; batch < 500 && isProgressiveDiscoveryActive(state); batch += 1) {
      await advanceProgressiveDiscovery(state, {
        onProgress: (current) => {
          const progress = discoveryProgress(current);
          snapshots.push(progress);
          if (checkedUnknownTotal || progress.state !== 'running') return;
          const active = progress.families.find((family) =>
            family.family === 'dmos' && family.activity?.phase === 'relationship-lookups');
          if (!active) return;
          const activityTotal = () => discoveryProgress(current)
            .families.find((family) => family.family === 'dmos')?.activity?.total;
          // A DMO cursor that stopped early has no final eligible set to count.
          current.families.dmos.degraded = true;
          expect(activityTotal()).toBeNull();
          current.families.dmos.degraded = false;
          // An expected-count repair can still add DMOs after this point. The
          // gap must exceed count tolerance (max 2, 1%) or no repair is queued.
          current.families.dmos.expectedTotal = dmoNames.length + 10;
          current.families.dmos.expectedTotalSource = 'response';
          expect(activityTotal()).toBeNull();
          current.families.dmos.expectedTotal = null;
          current.families.dmos.expectedTotalSource = null;
          checkedUnknownTotal = true;
        },
      });
    }
    expect(checkedUnknownTotal).toBe(true);

    const during = snapshots.find((progress) => progress.state === 'running'
      && progress.families.find((family) => family.family === 'dmos')?.activity?.phase === 'relationship-lookups');
    expect(during).toBeDefined();
    const dmos = during!.families.find((family) => family.family === 'dmos')!;
    expect(dmos.loaded).toBe(dmoNames.length);
    expect(dmos.hasMore).toBe(true);
    expect(dmos.activity).toMatchObject({
      phase: 'relationship-lookups',
      completed: expect.any(Number),
      pending: expect.any(Number),
      failed: 0,
      total: dmoNames.length,
      startedAt: expect.any(String),
    });

    // A static activity must never be mistaken for terminal state.
    const final = discoveryProgress(state);
    expect(final.state).toBe('complete');
    expect(final.families.find((family) => family.family === 'dmos')).toMatchObject({
      hasMore: false,
      activity: null,
    });
    expect(Object.keys(state.phaseStartedAt)).toHaveLength(0);
  });

  it('does not report complete when DMO relationship lookups fail', async () => {
    const relationshipErrors = Object.fromEntries(dmoNames.map((name) => [
      buildDmoRelationshipsPath(name, '65.0', dmoSpaces[name]!), 'ERROR: 500 Server Error',
    ]));
    const cli = fakeCli({}, {}, relationshipErrors);
    const state = await createProgressiveDiscovery({
      cli,
      alias: org.alias,
      org,
      retry,
      apiVersionSelection: { mode: 'latest' },
    });
    await drain(state);

    const snapshot = progressiveSnapshot(state);
    expect(snapshot.progress?.state).not.toBe('complete');
    expect(snapshot.progress?.families.find((family) => family.family === 'dmos')).toMatchObject({
      status: 'failed',
      hasMore: false,
    });
    expect(snapshot.warnings.some((warning) => warning.code === 'RELATIONSHIP_QUERY_FAILED')).toBe(true);
  });

  it('drains queued relationship lookups within one advance once primary settles', async () => {
    const names = Array.from({ length: 10 }, (_, index) => `Dmo_${String(index).padStart(2, '0')}__dlm`);
    const dmoPages: Record<string, string> = {};
    for (let offset = 0; offset < names.length; offset += 10) {
      dmoPages[buildDmoPath('65.0', offset)] = JSON.stringify({
        records: names.slice(offset, offset + 10).map((apiName) => ({
          apiName,
          label: apiName,
          isCustom: true,
          dataSpace: 'default',
        })),
        totalSize: names.length,
      });
    }
    dmoPages[buildDmoPath('65.0', names.length)] = JSON.stringify({
      records: [],
      totalSize: names.length,
      hasMore: false,
    });
    const mappingErrors = Object.fromEntries(names.map((name) => [
      buildMappingPath(name, '65.0', 'default'), mappingNotFoundOutput,
    ]));
    const state = await initializeProgressiveDiscovery({
      cli: fakeCli(dmoPages, {}, mappingErrors),
      alias: org.alias,
      org,
      retry,
      apiVersionSelection: { mode: 'latest' },
    });

    let advancesWithRelationshipTasks = 0;
    for (let batch = 0; batch < 100 && isProgressiveDiscoveryActive(state); batch += 1) {
      await advanceProgressiveDiscovery(state);
      if (state.relationshipQueries.tasks.length > 0) advancesWithRelationshipTasks += 1;
      if (state.relationshipQueries.tasks.length > 0
        && state.relationshipQueries.tasks.every((task) => task.done || task.failed)) break;
    }

    expect(state.relationshipQueries.tasks).toHaveLength(names.length);
    expect(state.relationshipQueries.tasks.every((task) => task.done && !task.failed)).toBe(true);
    expect(advancesWithRelationshipTasks).toBe(1);
  });

  it('stops queueing relationship lookups after a mid-drain family interrupt', async () => {
    const names = Array.from({ length: 12 }, (_, index) => `Dmo_${String(index).padStart(2, '0')}__dlm`);
    const dmoPages: Record<string, string> = {};
    for (let offset = 0; offset < names.length; offset += 10) {
      dmoPages[buildDmoPath('65.0', offset)] = JSON.stringify({
        records: names.slice(offset, offset + 10).map((apiName) => ({
          apiName,
          label: apiName,
          isCustom: true,
          dataSpace: 'default',
        })),
        totalSize: names.length,
      });
    }
    dmoPages[buildDmoPath('65.0', names.length)] = JSON.stringify({
      records: [],
      totalSize: names.length,
      hasMore: false,
    });
    const mappingErrors = Object.fromEntries(names.map((name) => [
      buildMappingPath(name, '65.0', 'default'), mappingNotFoundOutput,
    ]));
    const cli = fakeCli(dmoPages, {}, mappingErrors);
    const relationshipCalls = () => cli.calls.filter((path) => path.includes('/relationships?')).length;
    const state = await initializeProgressiveDiscovery({
      cli,
      alias: org.alias,
      org,
      retry,
      apiVersionSelection: { mode: 'latest' },
      maxRelationshipQueries: 4,
    });

    let interrupted = false;
    for (let batch = 0; batch < 100 && isProgressiveDiscoveryActive(state); batch += 1) {
      await advanceProgressiveDiscovery(state, {
        onProgress: (current) => {
          if (!interrupted && relationshipCalls() > 0) {
            interrupted = true;
            interruptProgressiveFamilies(current, ['dmos'], 'test interrupt');
          }
        },
      });
      if (interrupted && relationshipCalls() > 0) break;
    }

    expect(interrupted).toBe(true);
    // The in-flight batch may finish, but no further candidates may be queued.
    expect(relationshipCalls()).toBeLessThanOrEqual(3);
  });

  it('does not mark relationship tasks failed when the session signal aborts', async () => {
    const mappingErrors = Object.fromEntries(dmoNames.map((name) => [
      buildMappingPath(name, '65.0', dmoSpaces[name]!), mappingNotFoundOutput,
    ]));
    const cli = fakeCli({}, {}, mappingErrors);
    const original = cli.restGet.bind(cli);
    cli.restGet = async (alias, path, options) => {
      if (path.includes('/relationships?')) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 5);
          options?.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new Error('aborted'));
          }, { once: true });
        });
      }
      return original(alias, path, options);
    };
    const controller = new AbortController();
    const state = await initializeProgressiveDiscovery({
      cli,
      alias: org.alias,
      org,
      retry,
      apiVersionSelection: { mode: 'latest' },
      signal: controller.signal,
    });
    const relationshipCalls = () => cli.calls.filter((path) => path.includes('/relationships?')).length;

    for (let batch = 0; batch < 20; batch += 1) {
      await advanceProgressiveDiscovery(state, {
        onProgress: () => {
          if (relationshipCalls() > 0) controller.abort();
        },
      });
      if (controller.signal.aborted) break;
    }

    expect(controller.signal.aborted).toBe(true);
    expect(state.relationshipQueries.tasks.some((task) => task.failed)).toBe(false);
    expect(state.warnings.some((warning) => warning.code === 'RELATIONSHIP_QUERY_FAILED')).toBe(false);
  });

  it('reports skipped DLO rows once with the cumulative count', async () => {
    const cli = fakeCli({
      [dloPath]: JSON.stringify({
        records: [{ apiName: 'Good1_DLO__dll', fields: [] }, { fields: [] }],
        pagination: { pageToken: '2', total: 4 },
      }),
      [`${dloPath}&pageToken=2`]: JSON.stringify({
        records: [{ apiName: 'Good2_DLO__dll', fields: [] }, { fields: [] }, { fields: [] }],
        pagination: { total: 4 },
      }),
    });
    const state = await initializeProgressiveDiscovery({
      cli,
      alias: org.alias,
      org,
      retry,
      apiVersionSelection: { mode: 'latest' },
    });
    await drain(state);

    const skipped = state.warnings.filter((warning) => warning.family === 'dlos' && warning.code === 'ITEMS_SKIPPED');
    expect(skipped).toHaveLength(1);
    expect(skipped[0]!.message).toMatch(/^3 item\(s\) were skipped/);
  });

  it('reports skipped mapping rows in the cumulative skipped warning', async () => {
    const accountMappingPath = buildMappingPath('Account_DMO__dlm', '65.0', 'default');
    const cli = fakeCli({
      [accountMappingPath]: JSON.stringify({
        records: [
          {
            apiName: 'Account_Map',
            sourceObject: 'Account_DLO__dll',
            targetObject: 'Account_DMO__dlm',
            fieldMappings: [{ sourceField: 'Id', targetField: 'Id' }],
          },
          { apiName: 'Missing_Target_1', sourceObject: 'Account_DLO__dll', fieldMappings: [] },
          { apiName: 'Missing_Target_2', sourceObject: 'Account_DLO__dll', fieldMappings: [] },
        ],
      }),
    });
    const state = await initializeProgressiveDiscovery({
      cli,
      alias: org.alias,
      org,
      retry,
      apiVersionSelection: { mode: 'latest' },
    });
    await drain(state);

    const skipped = state.warnings.filter((warning) => warning.family === 'mappings' && warning.code === 'ITEMS_SKIPPED');
    expect(skipped).toHaveLength(1);
    expect(skipped[0]!.message).toMatch(/^2 item\(s\) were skipped/);
  });

  it('emits one mapping warning per failed DMO with the classified severity', async () => {
    for (const [label, output, severity] of [
      ['forbidden', 'ERROR running api request rest: status code 403 Forbidden', 'error'],
      ['unsupported', 'ERROR running api request rest: (404) Not Found', 'warning'],
    ] as const) {
      const mappingErrors = Object.fromEntries(dmoNames.map((name) => [
        buildMappingPath(name, '65.0', dmoSpaces[name]!), output,
      ]));
      const cli = fakeCli({}, {}, mappingErrors);
      const state = await initializeProgressiveDiscovery({
        cli,
        alias: org.alias,
        org,
        retry,
        apiVersionSelection: { mode: 'latest' },
      });
      await drain(state);

      const mappingWarnings = state.warnings.filter((warning) => warning.family === 'mappings' && warning.code !== 'MAPPINGS_SKIPPED');
      expect(mappingWarnings, label).toHaveLength(dmoNames.length);
      expect(mappingWarnings.every((warning) => warning.code === 'MAPPING_QUERY_FAILED'), label).toBe(true);
      expect(mappingWarnings.every((warning) => warning.severity === severity), label).toBe(true);
    }
  });

  it('does not mark a family failed when abort cancels its page request', async () => {
    const cli = fakeCli();
    const original = cli.restGet.bind(cli);
    const controller = new AbortController();
    let cancelledOnce = false;
    cli.restGet = async (alias, path, options) => {
      if (path.includes('/data-lake-objects') && !cancelledOnce) {
        cancelledOnce = true;
        controller.abort();
        // The real runner rejects aborts with exactly this error shape.
        throw new CliError('TIMEOUT', 'Salesforce CLI command was cancelled.');
      }
      return original(alias, path, options);
    };
    const state = await initializeProgressiveDiscovery({
      cli,
      alias: org.alias,
      org,
      retry,
      apiVersionSelection: { mode: 'latest' },
      signal: controller.signal,
    });

    for (let batch = 0; batch < 20 && !controller.signal.aborted; batch += 1) {
      await advanceProgressiveDiscovery(state);
    }
    // One more advance lets any retry of the cancelled page play out.
    await advanceProgressiveDiscovery(state);

    expect(cancelledOnce).toBe(true);
    expect(state.families.dlos.failed).toBe(false);
    expect(state.families.dlos.done).toBe(false);
  });

  it('keeps outstanding mapping lookups within the configured batch', async () => {
    const names = Array.from({ length: 25 }, (_, index) => `Dmo_${String(index).padStart(2, '0')}__dlm`);
    const dmoPages: Record<string, string> = {};
    for (let offset = 0; offset < names.length; offset += 10) {
      dmoPages[buildDmoPath('65.0', offset)] = JSON.stringify({
        records: names.slice(offset, offset + 10).map((apiName) => ({
          apiName,
          label: apiName,
          isCustom: true,
          dataSpace: 'default',
        })),
        totalSize: names.length,
      });
    }
    dmoPages[buildDmoPath('65.0', names.length)] = JSON.stringify({
      records: [],
      totalSize: names.length,
      hasMore: false,
    });
    const mappingPages = Object.fromEntries(names.map((name, index) => [
      buildMappingPath(name, '65.0', 'default'),
      JSON.stringify({
        records: [{
          apiName: `Map_${index}`,
          sourceObject: `Dlo_${index}__dll`,
          targetObject: name,
          fieldMappings: [{ sourceField: 'Id', targetField: 'Id' }],
        }],
      }),
    ]));
    const state = await initializeProgressiveDiscovery({
      cli: fakeCli({ ...dmoPages, ...mappingPages }),
      alias: org.alias,
      org,
      retry,
      apiVersionSelection: { mode: 'latest' },
      maxMappingQueries: 5,
    });

    let peakOutstanding = 0;
    for (let batch = 0; batch < 100 && isProgressiveDiscoveryActive(state); batch += 1) {
      await advanceProgressiveDiscovery(state);
      peakOutstanding = Math.max(peakOutstanding,
        state.mappings.tasks.filter((task) => !task.done && !task.failed).length);
    }

    expect(peakOutstanding).toBeLessThanOrEqual(5);
    expect(state.mappings.tasks).toHaveLength(names.length);
    expect(state.mappings.tasks.every((task) => task.done && !task.failed)).toBe(true);
    expect(progressiveSnapshot(state).progress?.state).toBe('complete');
  });

  it('reads final expected counts from first-page response envelopes without delaying rows', async () => {
    const cli = fakeCli();
    const state = await createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    const progress = progressiveSnapshot(state).progress!;
    const familyProgress = (family: string) => progress.families.find((entry) => entry.family === family)!;

    expect(familyProgress('dlos')).toMatchObject({ expectedTotal: 200, expectedTotalSource: 'response' });
    expect(familyProgress('data-spaces')).toMatchObject({ expectedTotal: 2, expectedTotalSource: 'response' });
    expect(familyProgress('data-streams')).toMatchObject({ expectedTotal: 1, expectedTotalSource: 'response' });
    expect(familyProgress('data-transforms')).toMatchObject({ expectedTotal: 1, expectedTotalSource: 'response' });
    expect(familyProgress('dmos').expectedTotal).toBeNull();
    expect(familyProgress('mappings').expectedTotal).toBeNull();
    expect(cli.calls).not.toContain(`${dloPath}?limit=1`);
  });

  it('loads a large Data Transform inventory in bounded offset pages', async () => {
    const pages = pagedTransforms();
    const cli = fakeCli({
      ...pages,
      [buildExpectedCountPath('data-transforms', '65.0')!]: JSON.stringify({
        dataTransforms: [],
        totalSize: 22,
      }),
    });
    const state = await createProgressiveDiscovery({
      cli,
      alias: org.alias,
      org,
      retry,
      apiVersionSelection: { mode: 'latest' },
    });

    expect(cli.calls).toContain(transformPath);
    expect(cli.calls).not.toContain(`${base}/data-transforms`);

    await drain(state);
    const snapshot = progressiveSnapshot(state);

    expect(snapshot.dataTransforms.map((transform) => transform.apiName)).toEqual(
      Array.from({ length: 22 }, (_, index) => `Transform_${String(index + 1).padStart(3, '0')}`),
    );
    expect(cli.calls).toContain(buildDataTransformPath('65.0', 20));
    expect(snapshot.capabilities.find((capability) => capability.family === 'data-transforms')).toMatchObject({
      status: 'available',
      itemCount: 22,
    });
    expect(snapshot.warnings.some((warning) => warning.code === 'OUTPUT_LIMIT')).toBe(false);
  });

  it('steps Data Transform pages down 5 → 2 → 1 after output limits and grows back', async () => {
    const overflow = new CliError('OUTPUT_LIMIT', 'Salesforce CLI output exceeded the safe size limit.');
    const mediumPath = (limit: number, offset: number) =>
      `${base}/data-transforms?filterGroup=Medium&limit=${limit}&offset=${offset}`;
    const page = (names: string[]) => JSON.stringify({
      dataTransforms: names.map((apiName) => ({ apiName, label: apiName, type: 'BATCH' })),
      totalSize: 6,
    });
    const names = ['Transform_001', 'Transform_002', 'Transform_003', 'Transform_004', 'Transform_005', 'Transform_006'];
    const cli = fakeCli({
      [mediumPath(1, 0)]: page([names[0]!]),
      [mediumPath(1, 1)]: page([names[1]!]),
      [mediumPath(1, 2)]: page([names[2]!]),
      [mediumPath(2, 3)]: page([names[3]!, names[4]!]),
      [mediumPath(2, 5)]: page([names[5]!]),
    }, {}, {}, {
      [mediumPath(5, 0)]: overflow,
      [mediumPath(2, 0)]: overflow,
    });
    const state = await createProgressiveDiscovery({
      cli,
      alias: org.alias,
      org,
      retry,
      apiVersionSelection: { mode: 'latest' },
    });
    await drain(state);
    const snapshot = progressiveSnapshot(state);

    expect(snapshot.dataTransforms.map((transform) => transform.apiName)).toEqual(names);
    expect(snapshot.capabilities.find((capability) => capability.family === 'data-transforms')).toMatchObject({
      status: 'available',
      itemCount: 6,
    });
    // Three clean pages at limit=1 grow one rung back for the next offset.
    expect(cli.calls).toContain(mediumPath(2, 3));
    expect(snapshot.warnings.filter((warning) => warning.code === 'PAGE_SIZE_REDUCED')).toHaveLength(1);
    expect(snapshot.warnings.some((warning) => warning.code === 'OUTPUT_LIMIT')).toBe(false);
    expect(snapshot.warnings.some((warning) => warning.code === 'TRANSFORM_ROW_COMPACT')).toBe(false);
  });

  it('reads one oversized Data Transform row as Small and resumes Medium, keeping earlier rows', async () => {
    const overflow = new CliError('OUTPUT_LIMIT', 'Salesforce CLI output exceeded the safe size limit.');
    const mediumPath = (limit: number, offset: number) =>
      `${base}/data-transforms?filterGroup=Medium&limit=${limit}&offset=${offset}`;
    const page = (names: string[]) => JSON.stringify({
      dataTransforms: names.map((apiName) => ({ apiName, label: apiName, type: 'BATCH' })),
      totalSize: 4,
    });
    const names = ['Transform_001', 'Transform_002', 'Transform_003', 'Transform_004'];
    const cli = fakeCli({
      [mediumPath(5, 0)]: page([names[0]!, names[1]!]),
      [buildDataTransformPath('65.0', 2, true)]: page([names[2]!]),
      [mediumPath(1, 3)]: page([names[3]!]),
    }, {}, {}, {
      [mediumPath(5, 2)]: overflow,
      [mediumPath(2, 2)]: overflow,
      [mediumPath(1, 2)]: overflow,
    });
    const state = await createProgressiveDiscovery({
      cli,
      alias: org.alias,
      org,
      retry,
      apiVersionSelection: { mode: 'latest' },
    });
    await drain(state);
    const snapshot = progressiveSnapshot(state);

    expect(snapshot.dataTransforms.map((transform) => transform.apiName)).toEqual(names);
    expect(cli.calls).toContain(buildDataTransformPath('65.0', 2, true));
    expect(cli.calls).toContain(mediumPath(1, 3));
    expect(snapshot.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        family: 'data-transforms',
        code: 'TRANSFORM_ROW_COMPACT',
        message: expect.stringMatching(/1 Data Transform row\(s\)/),
      }),
    ]));
    expect(snapshot.capabilities.find((capability) => capability.family === 'data-transforms')).toMatchObject({
      status: 'available',
      itemCount: 4,
    });
  });

  it('reports an actionable gap when even a single compact Data Transform is too large', async () => {
    const compactPath = buildDataTransformPath('65.0', 0, true);
    const mediumPath = (limit: number, offset: number) =>
      `${base}/data-transforms?filterGroup=Medium&limit=${limit}&offset=${offset}`;
    const overflow = new CliError('OUTPUT_LIMIT', 'Salesforce CLI output exceeded the safe size limit.');
    const cli = fakeCli({}, {}, {}, {
      [mediumPath(5, 0)]: overflow,
      [mediumPath(2, 0)]: overflow,
      [mediumPath(1, 0)]: overflow,
      [compactPath]: overflow,
    });
    const state = await createProgressiveDiscovery({
      cli,
      alias: org.alias,
      org,
      retry,
      apiVersionSelection: { mode: 'latest' },
    });
    await drain(state);
    const snapshot = progressiveSnapshot(state);

    expect(snapshot.dataTransforms).toHaveLength(0);
    expect(snapshot.capabilities.find((capability) => capability.family === 'data-transforms')).toMatchObject({
      status: 'error',
    });
    expect(snapshot.capabilities.find((capability) => capability.family === 'data-transforms')?.message)
      .toMatch(/too large.*smaller pages/i);
    expect(snapshot.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        family: 'data-transforms',
        code: 'OUTPUT_LIMIT',
        message: expect.stringMatching(/too large.*smaller pages/i),
      }),
    ]));
  });

  it('retries a reported count gap, then ends with a visible gap instead of looping forever', async () => {
    const records = Array.from({ length: 8 }, (_, index) => ({
      apiName: `Short_DLO_${String(index + 1).padStart(3, '0')}__dll`,
      fields: [],
    }));
    const cli = fakeCli({
      [dloPath]: JSON.stringify({ records, totalSize: 200 }),
    });
    const state = await createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    await drain(state);
    const snapshot = progressiveSnapshot(state);
    const dlos = snapshot.progress!.families.find((family) => family.family === 'dlos')!;

    expect(snapshot.dlos).toHaveLength(8);
    expect(dlos).toMatchObject({ expectedTotal: 200, status: 'partial', hasMore: false });
    expect(snapshot.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ family: 'dlos', code: 'EXPECTED_COUNT_MISMATCH' }),
    ]));
    expect(snapshot.progress!.state).toBe('complete');
    expect(cli.calls.filter((path) => path === dloPath).length).toBeLessThanOrEqual(3);
  });

  it('loads all DLOs when the server caps pages at 19 rows despite limit=20', async () => {
    const pages: Record<string, string> = {};
    for (let offset = 0; offset < 100; offset += 19) {
      const records = Array.from({ length: Math.min(19, 100 - offset) }, (_, index) => ({
        apiName: `DLO_${String(offset + index).padStart(3, '0')}__dll`,
        fields: [],
      }));
      const nextOffset = offset + records.length;
      const path = offset === 0 ? dloPath : `${base}/data-lake-objects?limit=20&offset=${offset}`;
      pages[path] = JSON.stringify({
        records,
        totalSize: 100,
        ...(nextOffset < 100
          ? { nextPageUrl: `/services/data/v65.0/ssot/data-lake-objects?limit=20&offset=${nextOffset}` }
          : {}),
      });
    }
    const cli = fakeCli(pages);
    const state = await createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    await drain(state);
    const snapshot = progressiveSnapshot(state);

    expect(snapshot.dlos).toHaveLength(100);
    expect(new Set(snapshot.dlos.map((dlo) => dlo.apiName)).size).toBe(100);
    expect(snapshot.capabilities.find((capability) => capability.family === 'dlos')).toMatchObject({
      status: 'available',
      itemCount: 100,
    });
    expect(cli.calls.filter((path) => path.startsWith(`${base}/data-lake-objects`))).toHaveLength(6);
  });

  it('ends a 681-vs-679 DLO gap as available with no whole-family replay', async () => {
    const pages: Record<string, string> = {};
    for (let offset = 0; offset < 679; offset += 19) {
      const records = Array.from({ length: Math.min(19, 679 - offset) }, (_, index) => ({
        apiName: `DLO_${String(offset + index).padStart(3, '0')}__dll`,
        fields: [],
      }));
      const nextOffset = offset + records.length;
      const path = offset === 0 ? dloPath : `${base}/data-lake-objects?limit=20&offset=${offset}`;
      pages[path] = JSON.stringify({
        records,
        totalSize: 681,
        ...(nextOffset < 679
          ? { nextPageUrl: `/services/data/v65.0/ssot/data-lake-objects?limit=20&offset=${nextOffset}` }
          : {}),
      });
    }
    const cli = fakeCli(pages);
    const state = await createProgressiveDiscovery({
      cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' }, maxPages: 10,
    });
    await drain(state);
    const snapshot = progressiveSnapshot(state);
    const dlos = snapshot.progress!.families.find((family) => family.family === 'dlos')!;

    expect(snapshot.dlos).toHaveLength(679);
    expect(new Set(snapshot.dlos.map((dlo) => dlo.apiName)).size).toBe(679);
    expect(dlos).toMatchObject({ expectedTotal: 681, status: 'complete', hasMore: false });
    expect(snapshot.capabilities.find((capability) => capability.family === 'dlos')?.status).toBe('available');
    expect(snapshot.warnings.filter((warning) => warning.code === 'EXPECTED_COUNT_SMALL_GAP')).toHaveLength(1);
    expect(snapshot.warnings.some((warning) => warning.code === 'EXPECTED_COUNT_MISMATCH')).toBe(false);
    // 36 pages of 19 rows, first page fetched exactly once: no replay, and the
    // scaled page cap (max(10, ceil(681/20)+10)) let the family finish.
    expect(cli.calls.filter((path) => path === dloPath)).toHaveLength(1);
    expect(cli.calls.filter((path) => path.startsWith(`${base}/data-lake-objects`))).toHaveLength(36);
  });

  it('stops a streams family after one empty page that still advertises more', async () => {
    const streamsPath = `${base}/data-streams?limit=10`;
    const cli = fakeCli({
      [streamsPath]: JSON.stringify({
        dataStreams: [],
        totalSize: 181,
        nextPageUrl: '/services/data/v65.0/ssot/data-streams?limit=10&offset=10',
      }),
    });
    const state = await createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    await drain(state);
    const snapshot = progressiveSnapshot(state);
    const streams = snapshot.progress!.families.find((family) => family.family === 'data-streams')!;

    expect(snapshot.dataStreams).toHaveLength(0);
    expect(streams).toMatchObject({ status: 'partial', hasMore: false });
    expect(snapshot.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        family: 'data-streams',
        code: 'EMPTY_PAGE_WITH_MORE',
        message: expect.stringMatching(/reports 181/),
      }),
    ]));
    expect(cli.calls.filter((path) => path === streamsPath)).toHaveLength(1);
    expect(cli.calls.some((path) => path.includes('offset=10'))).toBe(false);
  });

  it('shrinks streams from limit=10 to limit=5 after an output limit and keeps that size', async () => {
    const overflow = new CliError('OUTPUT_LIMIT', 'Salesforce CLI output exceeded the safe size limit.');
    const streamPage = (offset: number, count: number) => JSON.stringify({
      dataStreams: Array.from({ length: count }, (_, index) => ({
        apiName: `Stream_${String(offset + index).padStart(3, '0')}`,
      })),
      totalSize: 12,
      // The server URL carries the original limit=10; DCAT must keep limit=5.
      ...(offset + count < 12
        ? { nextPageUrl: `/services/data/v65.0/ssot/data-streams?limit=10&offset=${offset + count}` }
        : {}),
    });
    const cli = fakeCli({
      [`${base}/data-streams?limit=5`]: streamPage(0, 5),
      [`${base}/data-streams?limit=5&offset=5`]: streamPage(5, 5),
      [`${base}/data-streams?limit=5&offset=10`]: streamPage(10, 2),
    }, {}, {}, {
      [`${base}/data-streams?limit=10`]: overflow,
    });
    const state = await createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    await drain(state);
    const snapshot = progressiveSnapshot(state);

    expect(snapshot.dataStreams.map((stream) => stream.apiName)).toEqual(
      Array.from({ length: 12 }, (_, index) => `Stream_${String(index).padStart(3, '0')}`),
    );
    expect(snapshot.capabilities.find((capability) => capability.family === 'data-streams')).toMatchObject({
      status: 'available',
      itemCount: 12,
    });
    expect(cli.calls).toContain(`${base}/data-streams?limit=5&offset=10`);
    expect(snapshot.warnings.filter((warning) => warning.code === 'PAGE_SIZE_REDUCED')).toHaveLength(1);
  });

  it('ends available when a count-gap repair replay finds the missing rows', async () => {
    // First pass serves 90 of a reported 100 in one page. The single repair
    // replay serves the same 90 (deduped by seen keys) and then the missing
    // 10 on its second page — the family must end `available`, not `partial`
    // from a mismatch recorded while the replay was still in flight.
    const rows = (from: number, count: number) => Array.from({ length: count }, (_, index) => ({
      apiName: `Gap_DLO_${String(from + index).padStart(3, '0')}__dll`,
      fields: [],
    }));
    const baseCli = fakeCli();
    let dloCalls = 0;
    const cli: RestClient = {
      restGet: async (alias, path) => {
        if (path.startsWith(`${base}/data-lake-objects`)) {
          dloCalls += 1;
          if (dloCalls === 1) {
            return JSON.stringify({ records: rows(0, 90), totalSize: 100 });
          }
          if (dloCalls === 2) {
            return JSON.stringify({
              records: rows(0, 90),
              totalSize: 100,
              nextPageUrl: '/services/data/v65.0/ssot/data-lake-objects?limit=20&offset=90',
            });
          }
          return JSON.stringify({ records: rows(90, 10), totalSize: 100 });
        }
        return baseCli.restGet(alias, path);
      },
    };
    const state = await createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    await drain(state);
    const snapshot = progressiveSnapshot(state);

    expect(snapshot.dlos).toHaveLength(100);
    expect(new Set(snapshot.dlos.map((dlo) => dlo.apiName)).size).toBe(100);
    expect(snapshot.capabilities.find((capability) => capability.family === 'dlos')?.status).toBe('available');
    expect(snapshot.warnings.some((warning) => warning.code === 'EXPECTED_COUNT_MISMATCH')).toBe(false);
    expect(snapshot.progress?.state).toBe('complete');
  });

  it('reports Calculated Insights as unsupported with update guidance on an older bridge', async () => {
    const insightsPath = `${base}/calculated-insights?batchSize=50&offset=0`;
    const cli = fakeCli({}, {}, {}, {
      [insightsPath]: new CliError('COMMAND_FAILED', 'Unsupported bridge operation: calculated-insights'),
    });
    const state = await createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    await drain(state);
    const snapshot = progressiveSnapshot(state);

    const insights = snapshot.capabilities.find((capability) => capability.family === 'calculated-insights');
    expect(insights).toMatchObject({ status: 'unsupported' });
    expect(insights?.message).toMatch(/bridge is too old to read Calculated Insights/i);
    expect(snapshot.calculatedInsights).toEqual([]);
    expect(snapshot.dmos.length).toBeGreaterThan(0);
    // Optional families are quiet: unsupported on an old bridge is info.
    expect(snapshot.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ family: 'calculated-insights', code: 'UNSUPPORTED', severity: 'info' }),
    ]));
  });

  it('starts optional families only after the core families settle', async () => {
    const cli = fakeCli();
    const state = await initializeProgressiveDiscovery({
      cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' },
    });
    await advanceProgressiveDiscovery(state);

    // DLOs page through a next-token chain, so core has not settled yet and
    // no optional request may have been issued.
    expect(cli.calls.some((path) => path.includes('/calculated-insights'))).toBe(false);

    await drain(state);
    const snapshot = progressiveSnapshot(state);
    expect(cli.calls.some((path) => path.includes('/calculated-insights'))).toBe(true);
    expect(snapshot.calculatedInsights).toHaveLength(1);
    expect(snapshot.progress?.state).toBe('complete');
  });

  it('reads segments once per data space and dedupes them into one family', async () => {
    const cli = fakeCli();
    const state = await createProgressiveDiscovery({
      cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' },
    });
    await drain(state);
    const snapshot = progressiveSnapshot(state);

    expect(cli.calls.filter((path) => path === buildSegmentPath('65.0', 'default'))).toHaveLength(1);
    expect(cli.calls.filter((path) => path === buildSegmentPath('65.0', 'sales_space'))).toHaveLength(1);
    expect(snapshot.segments).toHaveLength(1);
    expect(snapshot.segments[0]).toMatchObject({
      apiName: 'Engaged_Accounts_Segment',
      segmentOnApiName: 'Account_DMO__dlm',
    });
    const segments = snapshot.capabilities.find((capability) => capability.family === 'segments');
    expect(segments).toMatchObject({ status: 'available', itemCount: 1 });
  });

  it('reads activations unscoped plus per extra space, deduped, and targets once', async () => {
    const cli = fakeCli();
    const state = await createProgressiveDiscovery({
      cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' },
    });
    await drain(state);
    const snapshot = progressiveSnapshot(state);

    expect(cli.calls.filter((path) => path === buildActivationPath('65.0', null))).toHaveLength(1);
    expect(cli.calls.filter((path) => path === buildActivationPath('65.0', 'sales_space'))).toHaveLength(1);
    expect(cli.calls.filter((path) => path === buildActivationTargetPath('65.0'))).toHaveLength(1);
    // The same two activations came back from both chains; dedupe keeps two.
    expect(snapshot.activations).toHaveLength(2);
    expect(snapshot.activations[0]).toMatchObject({
      developerName: 'Engagement_Email_Activation',
      segmentApiName: 'Engaged_Accounts_Segment',
      activationTargetId: 'target-email-001',
    });
    expect(snapshot.activationTargets).toHaveLength(1);
    expect(snapshot.capabilities.find((capability) => capability.family === 'activations'))
      .toMatchObject({ status: 'available', itemCount: 2 });
  });

  it('reads identity resolutions unscoped plus per extra space, deduped by id', async () => {
    const cli = fakeCli();
    const state = await createProgressiveDiscovery({
      cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' },
    });
    await drain(state);
    const snapshot = progressiveSnapshot(state);

    expect(cli.calls.filter((path) => path === buildIdentityResolutionPath('65.0', null))).toHaveLength(1);
    expect(cli.calls.filter((path) => path === buildIdentityResolutionPath('65.0', 'sales_space'))).toHaveLength(1);
    expect(snapshot.identityResolutions).toHaveLength(1);
    expect(snapshot.identityResolutions[0]).toMatchObject({
      rulesetId: 'rs-001',
      reconciliationRules: [{ unifiedDmoName: 'UnifiedAccountContact_DMO__dlm' }],
    });
    expect(JSON.stringify(snapshot.identityResolutions)).not.toContain('SENTINEL');
    expect(JSON.stringify(snapshot.identityResolutions)).not.toContain('987654');
  });

  it('reads data graphs per space with the raised output cap, and degrades oversized metadata to partial', async () => {
    const baseCli = fakeCli();
    const seenCaps: Array<number | undefined> = [];
    const cli = {
      calls: baseCli.calls,
      restGet: async (alias: string, path: string, options?: { maxOutputBytes?: number }) => {
        if (path.includes('/data-graphs/')) seenCaps.push(options?.maxOutputBytes);
        return baseCli.restGet(alias, path);
      },
    };
    const state = await createProgressiveDiscovery({
      cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' },
    });
    await drain(state);
    const snapshot = progressiveSnapshot(state);

    expect(snapshot.dataGraphs).toHaveLength(1);
    expect(snapshot.dataGraphs[0]).toMatchObject({
      developerName: 'Account_Engagement_Graph',
      memberDmoName: 'Account_DMO__dlm',
      relatedObjectNames: ['Contact_DMO__dlm'],
    });
    expect(seenCaps.length).toBeGreaterThan(0);
    expect(seenCaps.every((cap) => cap === 8_000_000)).toBe(true);
  });

  it('ends oversized data graph metadata as partial with an explicit message, no crash', async () => {
    const cli = fakeCli({}, {}, {}, {
      [buildDataGraphMetadataPath('65.0', 'default')]: new CliError(
        'COMMAND_FAILED',
        'Salesforce CLI output exceeded the safe size limit',
      ),
      [buildDataGraphMetadataPath('65.0', 'sales_space')]: new CliError(
        'COMMAND_FAILED',
        'Salesforce CLI output exceeded the safe size limit',
      ),
    });
    const state = await createProgressiveDiscovery({
      cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' },
    });
    await drain(state);
    const snapshot = progressiveSnapshot(state);

    expect(snapshot.dataGraphs).toEqual([]);
    expect(snapshot.capabilities.find((capability) => capability.family === 'data-graphs'))
      .toMatchObject({ status: 'partial' });
    expect(snapshot.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        family: 'data-graphs',
        code: 'OUTPUT_LIMIT',
        message: 'Data graph metadata is larger than 8 MB; some graphs were not read.',
      }),
    ]));
    expect(snapshot.progress?.state).toBe('complete');
  });

  it('reads data actions per space and targets once, storing no config or conditions', async () => {
    const cli = fakeCli();
    const state = await createProgressiveDiscovery({
      cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' },
    });
    await drain(state);
    const snapshot = progressiveSnapshot(state);

    expect(cli.calls.filter((path) => path === buildDataActionPath('65.0', 'default'))).toHaveLength(1);
    expect(cli.calls.filter((path) => path === buildDataActionPath('65.0', 'sales_space'))).toHaveLength(1);
    expect(cli.calls.filter((path) => path === buildDataActionTargetPath('65.0'))).toHaveLength(1);
    expect(snapshot.dataActions).toHaveLength(1);
    expect(snapshot.dataActions[0]).toMatchObject({
      developerName: 'Account_Engagement_Action',
      sources: [{ objectName: 'Account_DMO__dlm' }],
      dataGraphNames: ['Account_Engagement_Graph'],
      targetNames: ['Email_Send_Target'],
    });
    expect(snapshot.dataActionTargets).toHaveLength(1);
    expect(snapshot.dataActionTargets[0]).toMatchObject({ apiName: 'Email_Send_Target', type: 'Email' });
    expect('config' in snapshot.dataActionTargets[0]!).toBe(false);
    expect(JSON.stringify(snapshot.dataActions)).not.toContain('SENTINEL');
    expect(JSON.stringify(snapshot.dataActionTargets)).not.toContain('SENTINEL');
  });

  it('ends oversized data action metadata as partial with an explicit message, no crash', async () => {
    const cli = fakeCli({}, {}, {}, {
      [buildDataActionPath('65.0', 'default')]: new CliError(
        'COMMAND_FAILED',
        'Salesforce CLI output exceeded the safe size limit',
      ),
      [buildDataActionPath('65.0', 'sales_space')]: new CliError(
        'COMMAND_FAILED',
        'Salesforce CLI output exceeded the safe size limit',
      ),
    });
    const state = await createProgressiveDiscovery({
      cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' },
    });
    await drain(state);
    const snapshot = progressiveSnapshot(state);

    expect(snapshot.capabilities.find((capability) => capability.family === 'data-actions'))
      .toMatchObject({ status: 'partial' });
    expect(snapshot.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        family: 'data-actions',
        code: 'OUTPUT_LIMIT',
        message: 'Data action metadata is larger than one response can carry; some actions were not read.',
      }),
    ]));
    expect(snapshot.progress?.state).toBe('complete');
  });

  it('steps the segment ladder down on OUTPUT_LIMIT and ends with every row', async () => {
    const calls: string[] = [];
    const cli = {
      calls,
      restGet: async (_alias: string, path: string) => {
        calls.push(path);
        const url = new URL(path, 'https://dcat.local');
        const offset = Number(url.searchParams.get('offset') ?? 0);
        const batchSize = Number(url.searchParams.get('batchSize') ?? 50);
        const space = url.searchParams.get('dataspace') ?? 'default';
        if (path.includes('/segments') && batchSize > 10) {
          throw new CliError('COMMAND_FAILED', 'Salesforce CLI output exceeded the safe size limit');
        }
        if (path.includes('/segments')) {
          const total = space === 'default' ? 25 : 0;
          const records = Array.from(
            { length: Math.max(0, Math.min(batchSize, total - offset)) },
            (_, index) => ({ apiName: `Seg_${offset + index}`, dataSpace: space }),
          );
          return JSON.stringify({ segments: records, totalSize: total, batchSize, offset });
        }
        return fakeCli().restGet(_alias, path);
      },
    };
    const state = await createProgressiveDiscovery({
      cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' },
    });
    await drain(state);
    const snapshot = progressiveSnapshot(state);

    expect(snapshot.segments).toHaveLength(25);
    expect(snapshot.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ family: 'segments', code: 'PAGE_SIZE_REDUCED', severity: 'info' }),
    ]));
    expect(snapshot.capabilities.find((capability) => capability.family === 'segments')?.status).toBe('available');
  });

  it('reports a one-row segment count gap as available with an info note', async () => {
    const cli = {
      calls: [] as string[],
      restGet: async (_alias: string, path: string) => {
        const url = new URL(path, 'https://dcat.local');
        if (path.includes('/segments')) {
          const offset = Number(url.searchParams.get('offset') ?? 0);
          const batchSize = Number(url.searchParams.get('batchSize') ?? 50);
          const space = url.searchParams.get('dataspace') ?? 'default';
          if (space === 'sales_space') {
            return JSON.stringify({ segments: [], totalSize: 0, batchSize, offset });
          }
          // Report 38, return 37 total rows across pages.
          const records = Array.from(
            { length: Math.max(0, Math.min(batchSize, 37 - offset)) },
            (_, index) => ({ apiName: `Seg_G${offset + index}`, dataSpace: 'default' }),
          );
          return JSON.stringify({ segments: records, totalSize: 38, batchSize, offset });
        }
        return fakeCli().restGet(_alias, path);
      },
    };
    const state = await createProgressiveDiscovery({
      cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' },
    });
    await drain(state);
    const snapshot = progressiveSnapshot(state);

    expect(snapshot.segments).toHaveLength(37);
    expect(snapshot.capabilities.find((capability) => capability.family === 'segments')?.status).toBe('available');
    expect(snapshot.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ family: 'segments', code: 'EXPECTED_COUNT_SMALL_GAP', severity: 'info' }),
    ]));
  });

  it('degrades every deferred family quietly on an older bridge while core families load', async () => {
    const segmentsPath = buildSegmentPath('65.0', 'default');
    const activationsPath = buildActivationPath('65.0', null);
    const targetsPath = buildActivationTargetPath('65.0');
    const identityPath = buildIdentityResolutionPath('65.0', null);
    const graphsPath = buildDataGraphMetadataPath('65.0', 'default');
    const actionsPath = buildDataActionPath('65.0', 'default');
    const actionTargetsPath = buildDataActionTargetPath('65.0');
    const tooOld = (family: string) => new CliError('COMMAND_FAILED', `Unsupported bridge operation: ${family}`);
    const cli = fakeCli({}, {}, {}, {
      [segmentsPath]: tooOld('segments'),
      [buildSegmentPath('65.0', 'sales_space')]: tooOld('segments'),
      [activationsPath]: tooOld('activations'),
      [buildActivationPath('65.0', 'sales_space')]: tooOld('activations'),
      [targetsPath]: tooOld('activation-targets'),
      [identityPath]: tooOld('identity-resolutions'),
      [buildIdentityResolutionPath('65.0', 'sales_space')]: tooOld('identity-resolutions'),
      [graphsPath]: tooOld('data-graphs'),
      [buildDataGraphMetadataPath('65.0', 'sales_space')]: tooOld('data-graphs'),
      [actionsPath]: tooOld('data-actions'),
      [buildDataActionPath('65.0', 'sales_space')]: tooOld('data-actions'),
      [actionTargetsPath]: tooOld('data-action-targets'),
    });
    const state = await createProgressiveDiscovery({
      cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' },
    });
    await drain(state);
    const snapshot = progressiveSnapshot(state);

    // Core families still loaded.
    expect(snapshot.dlos.length).toBeGreaterThan(0);
    expect(snapshot.dmos.length).toBeGreaterThan(0);
    expect(snapshot.progress?.state).toBe('complete');
    for (const family of [
      'segments', 'activations', 'activation-targets', 'identity-resolutions',
      'data-graphs', 'data-actions', 'data-action-targets',
    ] as const) {
      const capability = snapshot.capabilities.find((entry) => entry.family === family);
      expect(capability?.status, family).toBe('unsupported');
      expect(capability?.message ?? '', family).toMatch(/bridge is too old/i);
      const warnings = snapshot.warnings.filter((warning) => warning.family === family);
      expect(warnings.length, family).toBeGreaterThan(0);
      expect(warnings.every((warning) => warning.severity === 'info'), family).toBe(true);
    }
  });

  it('flipping the opt-out on a settled session re-activates optional loading; flipping off mid-flight settles', async () => {
    const { setIncludeOptionalFamilies } = await import('./progressive.ts');
    const cli = fakeCli();
    const state = await createProgressiveDiscovery({
      cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' },
      includeOptionalFamilies: false,
    });
    await drain(state);
    expect(progressiveSnapshot(state).segments).toEqual([]);
    expect(isProgressiveDiscoveryActive(state)).toBe(false);

    setIncludeOptionalFamilies(state, true);
    expect(isProgressiveDiscoveryActive(state)).toBe(true);
    await drain(state);
    expect(progressiveSnapshot(state).segments).toHaveLength(1);
    expect(progressiveSnapshot(state).progress?.state).toBe('complete');
  });

  it('resuming a specific optional family after interruption clears its abandonment warning', async () => {
    const state = await initializeProgressiveDiscovery({
      cli: fakeCli(), alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' },
    });
    await advanceProgressiveDiscovery(state);
    interruptProgressiveDiscovery(state, 'test failure');
    expect(state.optionalFamilies.segments.abandoned).toBe(true);

    resumeProgressiveDiscovery(state, 'segments');
    expect(state.optionalFamilies.segments.abandoned).toBe(false);
    await drain(state);
    const snapshot = progressiveSnapshot(state);
    expect(snapshot.segments).toHaveLength(1);
    expect(snapshot.warnings.some((warning) => warning.code === 'OPTIONAL_FAMILIES_NOT_LOADED' && warning.family === 'segments')).toBe(false);
  });

  it('mode-switch suspension pauses quietly and resumes the same progress', async () => {
    const { suspendProgressiveDiscovery, resumeSuspendedProgressiveDiscovery } = await import('./progressive.ts');
    const cli = fakeCli();
    const state = await initializeProgressiveDiscovery({
      cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' },
    });
    await advanceProgressiveDiscovery(state);
    const loadedBefore = progressiveSnapshot(state).dlos.length;
    expect(loadedBefore).toBeGreaterThan(0);

    suspendProgressiveDiscovery(state);
    expect(isProgressiveDiscoveryActive(state)).toBe(false);
    const suspended = progressiveSnapshot(state);
    expect(suspended.dlos.length).toBeGreaterThanOrEqual(loadedBefore);
    // Quiet: no error/interruption warnings are added by suspension.
    expect(suspended.warnings.some((warning) => warning.code === 'DISCOVERY_INTERRUPTED')).toBe(false);
    expect(suspended.warnings.some((warning) => warning.code === 'DISCOVERY_SUSPENDED')).toBe(false);
    const callsAtSuspend = cli.calls.length;
    await advanceProgressiveDiscovery(state);
    expect(cli.calls.length).toBe(callsAtSuspend);

    expect(resumeSuspendedProgressiveDiscovery(state)).toBe(true);
    expect(isProgressiveDiscoveryActive(state)).toBe(true);
    await drain(state);
    const complete = progressiveSnapshot(state);
    expect(complete.dlos).toHaveLength(200);
    expect(complete.segments).toHaveLength(1);
    expect(complete.progress?.state).toBe('complete');
    // Stream enrichment still ran after resume (its catalog lookups happened).
    expect(cli.calls.some((path) => path.includes('/connectors'))).toBe(true);
  });

  it('flip-off chains stay stopped across a suspension resume', async () => {
    const { suspendProgressiveDiscovery, resumeSuspendedProgressiveDiscovery, setIncludeOptionalFamilies } =
      await import('./progressive.ts');
    const cli = fakeCli();
    const state = await createProgressiveDiscovery({
      cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' },
    });
    await drain(state);
    expect(progressiveSnapshot(state).segments).toHaveLength(1);

    // Turn optional families off, then suspend+resume: no new optional calls.
    setIncludeOptionalFamilies(state, false);
    const callsBefore = cli.calls.length;
    suspendProgressiveDiscovery(state);
    expect(resumeSuspendedProgressiveDiscovery(state)).toBe(true);
    await drain(state);
    expect(cli.calls.filter((path) => path.includes('/segments')).length)
      .toBe(cli.calls.slice(0, callsBefore).filter((path) => path.includes('/segments')).length);
  });

  it('issues zero optional requests when optional families are turned off', async () => {
    const cli = fakeCli();
    const state = await createProgressiveDiscovery({
      cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' },
      includeOptionalFamilies: false,
    });
    await drain(state);
    const snapshot = progressiveSnapshot(state);

    for (const marker of [
      '/calculated-insights', '/segments', '/activations', '/activation-targets',
      '/identity-resolutions', '/data-graphs', '/data-actions', '/data-action-targets',
    ]) {
      expect(cli.calls.some((path) => path.includes(marker)), marker).toBe(false);
    }
    expect(snapshot.calculatedInsights).toEqual([]);
    expect(snapshot.segments).toEqual([]);
    expect(snapshot.activations).toEqual([]);
    expect(snapshot.activationTargets).toEqual([]);
    expect(snapshot.identityResolutions).toEqual([]);
    expect(snapshot.dataGraphs).toEqual([]);
    expect(snapshot.dataActions).toEqual([]);
    expect(snapshot.dataActionTargets).toEqual([]);
    for (const family of [
      'calculated-insights', 'segments', 'activations', 'activation-targets',
      'identity-resolutions', 'data-graphs', 'data-actions', 'data-action-targets',
    ] as const) {
      const capability = snapshot.capabilities.find((entry) => entry.family === family);
      expect(capability, family).toMatchObject({ status: 'not-started', message: 'Turned off in Settings' });
    }
    expect(snapshot.progress?.state).toBe('complete');
  });

  it('uses cursor completion when no trustworthy count is available', async () => {
    const countPath = buildExpectedCountPath('dlos', '65.0')!;
    const records = Array.from({ length: 8 }, (_, index) => ({
      apiName: `Unknown_Total_DLO_${String(index + 1).padStart(3, '0')}__dll`,
      fields: [],
    }));
    const cli = fakeCli({
      [dloPath]: JSON.stringify({ records, pagination: { pageToken: '2' } }),
      [`${dloPath}&pageToken=2`]: JSON.stringify({ records: [] }),
    }, {}, { [countPath]: 'ERROR running api request rest: 403 Forbidden' });
    const state = await createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    await drain(state);
    const snapshot = progressiveSnapshot(state);
    const dlos = snapshot.progress!.families.find((family) => family.family === 'dlos')!;

    expect(dlos.expectedTotal).toBeNull();
    expect(dlos.status).toBe('complete');
    expect(snapshot.progress!.state).toBe('complete');
    expect(snapshot.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ family: 'dlos', code: 'COUNT_PROBE_FAILED' }),
    ]));
  });

  it('does not expose a page-local total as complete while another page remains', async () => {
    const records = Array.from({ length: 8 }, (_, index) => ({
      apiName: `Page_DLO_${String(index + 1).padStart(3, '0')}__dll`,
      fields: [],
    }));
    const cli = fakeCli({
      [dloPath]: JSON.stringify({ records, pagination: { pageToken: '2', total: records.length } }),
    });
    const state = await createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });

    expect(progressiveSnapshot(state).progress?.families.find((family) => family.family === 'dlos'))
      .toMatchObject({ status: 'partial', loaded: 8, total: null, hasMore: true });

    await advanceProgressiveDiscovery(state);
    expect(progressiveSnapshot(state).progress?.families.find((family) => family.family === 'dlos'))
      .toMatchObject({ status: 'partial', expectedTotal: 200, hasMore: true });
  });

  it('keeps earlier pages when a late page fails and resumes from the checkpoint', async () => {
    const page2 = `${dloPath}&pageToken=2`;
    const failures: Record<string, number> = { [page2]: retry.maxAttempts };
    const cli = fakeCli({}, failures);
    const state = await createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    await advanceProgressiveDiscovery(state);
    // Optional families may still be fetching in this batch; settle them so
    // the failed core family is the terminal state under test.
    for (let batch = 0; batch < 10 && isProgressiveDiscoveryActive(state); batch += 1) {
      await advanceProgressiveDiscovery(state);
    }

    expect(progressiveSnapshot(state).dlos).toHaveLength(10);
    expect(progressiveSnapshot(state).progress?.state).toBe('failed');
    expect(progressiveSnapshot(state).progress?.families.find((family) => family.family === 'dlos'))
      .toMatchObject({ status: 'failed', loaded: 10, hasMore: false });
    expect(cli.calls.filter((path) => path === page2)).toHaveLength(retry.maxAttempts);

    failures[page2] = 0;
    resumeProgressiveDiscovery(state, 'dlos');
    await drain(state);

    expect(progressiveSnapshot(state).dlos).toHaveLength(200);
    expect(progressiveSnapshot(state).progress?.state).toBe('complete');
    expect(cli.calls.filter((path) => path === page2)).toHaveLength(retry.maxAttempts + 1);
  });

  it('stops a repeated-cursor loop instead of duplicating rows', async () => {
    const page1 = JSON.stringify({
      records: [{ apiName: 'Loop_DLO__dll', fields: [] }],
      pagination: { nextToken: 'loop-token', total: 2 },
    });
    const cli = fakeCli({
      [dloPath]: page1,
      [`${dloPath}&nextToken=loop-token`]: page1,
    });
    const state = await createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    await drain(state);

    expect(progressiveSnapshot(state).dlos).toHaveLength(1);
    expect(progressiveSnapshot(state).warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ family: 'dlos', code: 'CONTINUATION_LOOP' }),
    ]));
    expect(progressiveSnapshot(state).capabilities.find((capability) => capability.family === 'dlos'))
      .toMatchObject({ status: 'partial', itemCount: 1 });
    expect(progressiveSnapshot(state).progress?.state).toBe('complete');
  });

  it('terminates a progressive session when API-version discovery is unsupported', async () => {
    const cli: RestClient = {
      restGet: async () => {
        throw new CliError('COMMAND_FAILED', 'ERROR running api request rest: (404) Not Found');
      },
    };
    const state = await createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    const snapshot = progressiveSnapshot(state);

    expect(snapshot.apiVersion).toBeNull();
    expect(snapshot.capabilities.find((capability) => capability.family === 'api-versions'))
      .toMatchObject({ status: 'unsupported' });
    expect(snapshot.capabilities.filter((capability) => capability.family !== 'api-versions')
      .every((capability) => capability.status === 'unsupported')).toBe(true);
    expect(snapshot.progress?.state).toBe('failed');
    expect(isProgressiveDiscoveryActive(state)).toBe(false);
  });

  it('keeps a forbidden API-version probe forbidden instead of downgrading it to a generic error', async () => {
    const cli: RestClient = {
      restGet: async () => {
        throw new CliError('COMMAND_FAILED', 'ERROR running api request rest: status code 403 Forbidden');
      },
    };
    const state = await createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    const snapshot = progressiveSnapshot(state);

    expect(snapshot.capabilities.find((capability) => capability.family === 'api-versions'))
      .toMatchObject({ status: 'forbidden' });
    expect(snapshot.capabilities.filter((capability) => capability.family !== 'api-versions')
      .every((capability) => capability.status === 'forbidden')).toBe(true);
  });

  it('does not double-count expected totals for overlapping activation scopes', async () => {
    // Activations scoping is unverified (the endpoint documents no dataspace
    // parameter): both the unscoped and per-space chains can return the same
    // rows and the same reported total. Summing both totals would report a
    // false count gap on a complete load.
    const rows = Array.from({ length: 60 }, (_, index) => ({
      id: `act-${String(index + 1).padStart(3, '0')}`,
      developerName: `Act_${index + 1}`,
      name: `Activation ${index + 1}`,
    }));
    const page = JSON.stringify({ activations: rows, totalSize: 60, batchSize: 50, offset: 0 });
    const cli = fakeCli({
      [buildActivationPath('65.0', null)]: page,
      [buildActivationPath('65.0', 'sales_space')]: page,
    });
    const state = await createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    await drain(state);
    const snapshot = progressiveSnapshot(state);

    expect(snapshot.activations).toHaveLength(60);
    expect(snapshot.capabilities.find((capability) => capability.family === 'activations'))
      .toMatchObject({ status: 'available' });
    expect(snapshot.warnings.some((warning) => warning.code === 'EXPECTED_COUNT_MISMATCH')).toBe(false);
  });

  it('dedupes name-only activation rows returned by overlapping scopes', async () => {
    // Rows without id/developerName fall back to a whole-row identity; the
    // per-task provenance (endpoint/retrievedAt) must not split one row into
    // two inventory entries.
    const page = JSON.stringify({ activations: [{ name: 'Act One' }] });
    const cli = fakeCli({
      [buildActivationPath('65.0', null)]: page,
      [buildActivationPath('65.0', 'sales_space')]: page,
    });
    const state = await createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    await drain(state);

    expect(progressiveSnapshot(state).activations).toHaveLength(1);
  });

  it('does not claim a terminally failed family is still being retrieved', async () => {
    const cli = fakeCli({}, {}, { [`${dloPath}&pageToken=2`]: 'ERROR running api request rest: status code 500 Server Error' });
    const state = await createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    await drain(state);
    const snapshot = progressiveSnapshot(state);
    const capability = snapshot.capabilities.find((entry) => entry.family === 'dlos');

    expect(snapshot.dlos.length).toBeGreaterThan(0);
    expect(capability?.status).toBe('partial');
    expect(capability?.message).not.toContain('still being retrieved');
    expect(capability?.message).toMatch(/failed|stopped|kept/i);
  });

  it('does not let resume clear a forbidden family', async () => {
    const cli = fakeCli({}, {}, { [dloPath]: 'ERROR running api request rest: 403 Forbidden' });
    const state = await createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    const before = progressiveSnapshot(state);

    expect(before.capabilities.find((capability) => capability.family === 'dlos')?.status).toBe('forbidden');
    expect(before.progress?.families.find((family) => family.family === 'dlos'))
      .toMatchObject({ status: 'failed', errorStatus: 'forbidden' });

    resumeProgressiveDiscovery(state, 'dlos');
    const after = progressiveSnapshot(state);
    expect(after.capabilities.find((capability) => capability.family === 'dlos')?.status).toBe('forbidden');
    expect(after.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ family: 'dlos', code: 'FORBIDDEN' }),
    ]));
  });

  it('stamps later pages and the snapshot with page retrieval time', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-18T00:00:00.000Z'));
    try {
      const state = await createProgressiveDiscovery({ cli: fakeCli(), alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
      const firstPageTime = progressiveSnapshot(state).dlos[0]?.provenance.retrievedAt;

      vi.setSystemTime(new Date('2026-11-18T00:05:00.000Z'));
      await advanceProgressiveDiscovery(state);

      const lastItem = progressiveSnapshot(state).dlos.at(-1);
      expect(firstPageTime).toBe('2026-11-18T00:00:00.000Z');
      expect(lastItem?.provenance.retrievedAt).toBe('2026-11-18T00:05:00.000Z');
      expect(state.generatedAt).toBe('2026-11-18T00:05:00.000Z');
    } finally {
      vi.useRealTimers();
    }
  });

  it('completes when no DMOs exist and mapping lookup is intentionally skipped', async () => {
    const cli = fakeCli({
      [dmoPath]: JSON.stringify({ records: [] }),
    });
    const state = await createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    await drain(state);
    const snapshot = progressiveSnapshot(state);

    expect(snapshot.dmos).toHaveLength(0);
    expect(snapshot.progress?.state).toBe('complete');
    expect(snapshot.progress?.families.find((family) => family.family === 'mappings'))
      .toMatchObject({ status: 'not-started', loaded: 0, hasMore: false });
    expect(snapshot.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ family: 'mappings', code: 'MAPPINGS_SKIPPED' }),
    ]));
  });

  it('loads DMO offset pages without a continuation token', async () => {
    const fullPage = JSON.stringify({
      dataModelObject: Array.from({ length: 100 }, (_, index) => ({
        name: `Standard_${index}__dlm`,
        dataSpaceName: 'default',
        isEnabled: false,
        fields: [],
      })),
    });
    const nextPath = `${base}/data-model-objects?limit=25&offset=100`;
    const cli = fakeCli({
      [dmoPath]: fullPage,
      [nextPath]: dmosOffsetPage2Json,
      [buildMappingPath('Page2_DMO__dlm', '65.0', 'default')]: mappingsJson,
    });
    const state = await createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    await drain(state);
    const snapshot = progressiveSnapshot(state);

    expect(snapshot.dmos).toHaveLength(101);
    expect(cli.calls.filter((path) => path === nextPath)).toHaveLength(1);
    expect(snapshot.capabilities.find((capability) => capability.family === 'dmos')).toMatchObject({
      status: 'available',
      itemCount: 101,
    });
    expect(snapshot.warnings.every((warning) => warning.severity !== 'error')).toBe(true);
  });

  it('starts mapping lookups before every DMO page has arrived', async () => {
    const eligibleName = 'Enabled_DMO__dlm';
    const fullPage = JSON.stringify({
      dataModelObject: [
        { name: eligibleName, dataSpaceName: 'default', isEnabled: true, fields: [] },
        ...Array.from({ length: 99 }, (_, index) => ({
          name: `Standard_${index}__dlm`,
          dataSpaceName: 'default',
          isEnabled: false,
          fields: [],
        })),
      ],
    });
    const nextPath = `${base}/data-model-objects?limit=25&offset=100`;
    const secondPage = JSON.stringify({
      dataModelObject: Array.from({ length: 100 }, (_, index) => ({
        name: `Later_${index}__dlm`,
        dataSpaceName: 'default',
        isEnabled: false,
        fields: [],
      })),
    });
    const mappingPath = buildMappingPath(eligibleName, '65.0', 'default');
    const cli = fakeCli({
      [dmoPath]: fullPage,
      [nextPath]: secondPage,
      [mappingPath]: mappingsJson,
    });
    const state = await createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });

    expect(cli.calls).toContain(mappingPath);
    expect(cli.calls).not.toContain(buildDmoRelationshipsPath(eligibleName, '65.0', 'default'));
    expect(progressiveSnapshot(state).mappings).toHaveLength(2);
    expect(state.families.dmos.done).toBe(false);
  });

  it('follows nextPageUrl for live stream responses', async () => {
    const streamPage1 = JSON.stringify({
      currentPageUrl: '/services/data/v65.0/ssot/data-streams?limit=10&offset=1',
      dataStreams: [{
        name: 'Account_Stream',
        connectorInfo: {
          connectorType: 'SalesforceDotCom',
          connectorDetails: { name: 'SalesforceDotCom_Home', type: 'SalesforceDotCom' },
        },
        dataSource: 'Salesforce_Home',
        dataLakeObjectInfo: { name: 'Account_DLO__dll' },
      }],
      nextPageUrl: '/services/data/v65.0/ssot/data-streams?limit=10&offset=11',
      totalSize: 2,
    });
    const streamPage2 = JSON.stringify({
      dataStreams: [{ name: 'Order_Stream', dataLakeObjectInfo: { name: 'Order_DLO__dll' } }],
      totalSize: 2,
    });
    const cli = fakeCli({
      [`${base}/data-streams?limit=10`]: streamPage1,
      [`${base}/data-streams?limit=10&offset=11`]: streamPage2,
    });
    const state = await createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    await drain(state);
    const snapshot = progressiveSnapshot(state);

    expect(snapshot.dataStreams.map((stream) => stream.apiName)).toEqual(['Account_Stream', 'Order_Stream']);
    expect(snapshot.dataStreams[0]).toMatchObject({
      sourceConnector: 'SalesforceDotCom',
      sourceConnectorLabel: 'Salesforce CRM',
      sourceConnectionLabel: 'EPIC OrgFarm',
    });
    expect(snapshot.capabilities.find((capability) => capability.family === 'data-streams')?.itemCount).toBe(2);
  });

  it('keeps distinct streams that share an apiName across connectors', async () => {
    // Salesforce allows two streams with one API name from different
    // connectors/targets; the browser merge already keys them by
    // apiName|connector|target. The producer must not dedupe them away and
    // then report the family available with a short count.
    const streamsPage = JSON.stringify({
      dataStreams: [
        {
          name: 'Shared_Stream',
          connectorInfo: { connectorDetails: { name: 'Home_A', type: 'SalesforceDotCom' } },
          dataLakeObjectInfo: { name: 'Account_DLO__dll' },
        },
        {
          name: 'Shared_Stream',
          connectorInfo: { connectorDetails: { name: 'Home_B', type: 'SAP' } },
          dataLakeObjectInfo: { name: 'Order_DLO__dll' },
        },
      ],
      totalSize: 2,
    });
    const cli = fakeCli({ [`${base}/data-streams?limit=10`]: streamsPage });
    const state = await createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    await drain(state);
    const snapshot = progressiveSnapshot(state);

    expect(snapshot.dataStreams).toHaveLength(2);
    expect(snapshot.dataStreams.map((stream) => stream.targetDlo)).toEqual(['Account_DLO__dll', 'Order_DLO__dll']);
    expect(snapshot.capabilities.find((capability) => capability.family === 'data-streams')).toMatchObject({
      status: 'available',
      itemCount: 2,
    });
  });

  it('does not mark a DMO-specific mapping NOT_FOUND as a failed family', async () => {
    const cli = fakeCli({}, {}, {
      [buildMappingPath('Account_DMO__dlm', '65.0', 'default')]: mappingNotFoundOutput,
    });
    const state = await createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    await drain(state);
    const snapshot = progressiveSnapshot(state);

    expect(snapshot.warnings.every((warning) => warning.severity !== 'error')).toBe(true);
    expect(snapshot.capabilities.find((capability) => capability.family === 'mappings')).toMatchObject({
      status: 'available',
      itemCount: 2,
    });
  });

  it('loads the same per-DMO relationships as one-shot discovery', async () => {
    const relationshipPath = buildDmoRelationshipsPath('Account_DMO__dlm', '65.0', 'default');
    const cli = fakeCli({ [relationshipPath]: dmoRelationshipsJson });
    const state = await createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    await drain(state);
    const snapshot = progressiveSnapshot(state);

    expect(cli.calls).toContain(relationshipPath);
    expect(snapshot.relationships).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: '0geDEMO000000001AAA',
        source: 'Account_DMO__dlm',
        target: 'Contact_DMO__dlm',
        label: 'ContactId',
        targetField: 'Id',
        cardinality: 'ManyToOne',
        status: 'INACTIVE',
        certainty: 'confirmed',
      }),
    ]));
    expect(snapshot.progress?.state).toBe('complete');
  });

  it('follows offset continuation for relationship pages beyond the request limit', async () => {
    const relationshipPath = buildDmoRelationshipsPath('Account_DMO__dlm', '65.0', 'default');
    const secondPagePath = `${relationshipPath}&offset=25`;
    const template = JSON.parse(dmoRelationshipsJson) as { relationships: Record<string, unknown>[] };
    const rows = Array.from({ length: 30 }, (_, index) => ({
      ...template.relationships[0]!,
      id: `0geREL${String(index).padStart(3, '0')}AAA`,
    }));
    const page = (relationships: unknown[]) => JSON.stringify({
      currentPageUrl: relationshipPath,
      relationships,
      totalSize: rows.length,
    });
    const cli = fakeCli({
      [relationshipPath]: page(rows.slice(0, 25)),
      [secondPagePath]: page(rows.slice(25)),
    });
    const state = await createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    await drain(state);
    const snapshot = progressiveSnapshot(state);

    expect(cli.calls).toContain(secondPagePath);
    expect(snapshot.relationships.filter((edge) => edge.id.startsWith('0geREL'))).toHaveLength(30);
    expect(snapshot.progress?.state).toBe('complete');
  });

  it('retries transient page failures with bounded attempts', async () => {
    let attempts = 0;
    const result = await withPageRetry(async () => {
      attempts += 1;
      if (attempts < 3) throw new CliError('COMMAND_FAILED', 'ERROR: 429 rate limit');
      return 'ok';
    }, retry);

    expect(result.value).toBe('ok');
    expect(result.attempts).toBe(3);
    expect(result.retried).toBe(true);
    expect(attempts).toBe(3);
  });

  it('publishes a snapshot after every committed page', async () => {
    const loadedCounts: number[] = [];
    await createProgressiveDiscovery({
      cli: fakeCli(),
      alias: org.alias,
      org,
      retry,
      apiVersionSelection: { mode: 'latest' },
      onProgress: (current) => {
        const progress = progressiveSnapshot(current).progress;
        if (progress) loadedCounts.push(progress.loaded);
      },
    });

    expect(loadedCounts.length).toBeGreaterThan(1);
    expect(loadedCounts.at(-1)).toBeGreaterThan(loadedCounts[0]!);
  });

  it('keeps loading past an exhausted window instead of terminalising unfinished pages', async () => {
    const state = await createProgressiveDiscovery({
      cli: fakeCli(),
      alias: org.alias,
      org,
      retry,
      apiVersionSelection: { mode: 'latest' },
      maxDurationMs: 0,
    });

    expect(isProgressiveDiscoveryActive(state)).toBe(true);
    expect(progressiveSnapshot(state).progress?.state).toBe('running');
    expect(progressiveSnapshot(state).warnings).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'DISCOVERY_DEADLINE' }),
    ]));

    await drain(state);
    const complete = progressiveSnapshot(state);
    expect(complete.progress?.state).toBe('complete');
    expect(complete.dlos).toHaveLength(200);
  });

  it('clears legacy deadline gaps when an older session is resumed', async () => {
    const state = await createProgressiveDiscovery({ cli: fakeCli(), alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    await drain(state);
    state.warnings.push({
      family: 'dlos',
      code: 'DISCOVERY_DEADLINE',
      message: 'Discovery stopped after an earlier window.',
      severity: 'warning',
    });
    state.timedOut = true;
    expect(isProgressiveDiscoveryActive(state)).toBe(false);

    resumeProgressiveDiscovery(state);

    expect(isProgressiveDiscoveryActive(state)).toBe(true);
    expect(state.timedOut).toBe(false);
    expect(progressiveSnapshot(state).warnings).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'DISCOVERY_DEADLINE' }),
    ]));

    await drain(state);
    expect(progressiveSnapshot(state).progress?.state).toBe('complete');
  });

  it('resumes a background interruption without discarding earlier pages', async () => {
    const state = await initializeProgressiveDiscovery({ cli: fakeCli(), alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    await advanceProgressiveDiscovery(state);
    const loadedBefore = progressiveSnapshot(state).dlos.length;
    interruptProgressiveDiscovery(state, 'test failure');
    expect(isProgressiveDiscoveryActive(state)).toBe(false);

    resumeProgressiveDiscovery(state);
    expect(isProgressiveDiscoveryActive(state)).toBe(true);
    await drain(state);

    expect(progressiveSnapshot(state).progress?.state).toBe('complete');
    expect(progressiveSnapshot(state).warnings).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'DISCOVERY_INTERRUPTED' }),
    ]));
    expect(progressiveSnapshot(state).dlos.length).toBeGreaterThan(loadedBefore);
  });

  it('restarts only the requested families without discarding the rest of the session', async () => {
    const state = await createProgressiveDiscovery({
      cli: fakeCli(),
      alias: org.alias,
      org,
      retry,
      apiVersionSelection: { mode: 'latest' },
    });
    await drain(state);
    const spacesBefore = state.families['data-spaces'].items.length;
    const dlosBefore = state.families.dlos.items.length;
    const mappingsBefore = state.mappings.items.length;
    const relationshipsBefore = state.relationships.length;
    state.warnings.push({
      family: 'dlos',
      code: 'MORE_ITEMS_AVAILABLE',
      severity: 'warning',
      message: 'Old DLO gap.',
    });

    restartProgressiveDiscovery(state, ['dlos'], 'restart-dlos');

    expect(state.generation).toBe('restart-dlos');
    expect(state.families.dlos.items).toEqual([]);
    expect(state.warnings.some((warning) => warning.family === 'dlos')).toBe(false);
    expect(state.families['data-spaces'].items).toHaveLength(spacesBefore);
    expect(state.mappings.items).toHaveLength(mappingsBefore);
    expect(state.relationships).toHaveLength(relationshipsBefore);

    await drain(state);
    expect(state.families.dlos.items).toHaveLength(dlosBefore);
    expect(state.families['data-spaces'].items).toHaveLength(spacesBefore);

    restartProgressiveDiscovery(state, ['dmos'], 'restart-dmos');
    expect(state.relationships).toEqual([]);
    expect(state.relationshipQueries.tasks).toEqual([]);
    expect(state.families.dlos.items).toHaveLength(dlosBefore);
    expect(state.mappings.items).toHaveLength(mappingsBefore);
  });

  it('does not duplicate rows when a scoped restart lands while a page is in flight', async () => {
    const baseCli = fakeCli();
    let releaseDmo!: () => void;
    const dmoGate = new Promise<void>((resolve) => { releaseDmo = resolve; });
    let dmoCalls = 0;
    const cli: RestClient = {
      restGet: async (alias, path) => {
        if (path === dmoPath) {
          dmoCalls += 1;
          if (dmoCalls === 1) await dmoGate;
        }
        return baseCli.restGet(alias, path);
      },
    };
    const state = await initializeProgressiveDiscovery({
      cli,
      alias: org.alias,
      org,
      retry,
      apiVersionSelection: { mode: 'latest' },
    });
    const advancing = advanceProgressiveDiscovery(state);
    await vi.waitFor(() => {
      expect(dmoCalls).toBeGreaterThanOrEqual(1);
    });

    // A page-level refresh restarts the DMO family while its first page is
    // still in flight. The stale page must not merge into the fresh family:
    // its rows would land once from the stale page and again from the fresh
    // pass, because the seen-key set belongs to the replaced cursor.
    restartProgressiveDiscovery(state, ['dmos'], 'restart-mid-page');
    releaseDmo();
    await advancing;
    await drain(state);

    const snapshot = progressiveSnapshot(state);
    expect(snapshot.dmos.map((dmo) => dmo.apiName)).toEqual(dmoNames);
  });

  it('drops a stale relationship page that lands after a scoped DMO restart', async () => {
    const relationshipPath = buildDmoRelationshipsPath('Account_DMO__dlm', '65.0', 'default');
    const baseCli = fakeCli({ [relationshipPath]: dmoRelationshipsJson });
    let releaseRel!: () => void;
    const relGate = new Promise<void>((resolve) => { releaseRel = resolve; });
    let relCalls = 0;
    const cli: RestClient = {
      restGet: async (alias, path, options) => {
        if (path === relationshipPath) {
          relCalls += 1;
          if (relCalls === 1) await relGate;
        }
        return baseCli.restGet(alias, path, options);
      },
    };
    const state = await initializeProgressiveDiscovery({
      cli,
      alias: org.alias,
      org,
      retry,
      apiVersionSelection: { mode: 'latest' },
    });
    // Advance until the relationship lookup for Account_DMO is in flight.
    let advancing: Promise<unknown> | undefined;
    for (let attempt = 0; attempt < 50 && relCalls === 0; attempt += 1) {
      advancing = advanceProgressiveDiscovery(state);
      // Let this tick run until it blocks on the gated relationship page or
      // settles; a blocked tick is the one we restart under.
      const settled = await Promise.race([
        advancing.then(() => true),
        new Promise<false>((resolve) => { setTimeout(() => resolve(false), 25); }),
      ]);
      if (!settled) break;
      advancing = undefined;
    }
    expect(relCalls).toBeGreaterThanOrEqual(1);
    expect(advancing).toBeDefined();

    restartProgressiveDiscovery(state, ['dmos'], 'restart-mid-relationship');
    releaseRel();
    await advancing;

    // The stale page must not merge into the fresh pass: the fresh DMO
    // family has no items yet, so no relationship edge may exist yet either.
    expect(state.families.dmos.items).toEqual([]);
    expect(progressiveSnapshot(state).relationships).toEqual([]);

    await drain(state);
    const snapshot = progressiveSnapshot(state);
    expect(snapshot.dmos.map((dmo) => dmo.apiName)).toEqual(dmoNames);
    expect(new Set(snapshot.relationships.map((edge) => edge.id)).size).toBe(snapshot.relationships.length);
  });

  it('does not duplicate streams when a scoped restart lands during enrichment', async () => {
    const catalogPath = buildConnectorCatalogPath('65.0');
    const baseCli = fakeCli();
    let releaseCatalog!: () => void;
    const catalogGate = new Promise<void>((resolve) => { releaseCatalog = resolve; });
    let catalogCalls = 0;
    const cli: RestClient = {
      restGet: async (alias, path, options) => {
        if (path === catalogPath) {
          catalogCalls += 1;
          if (catalogCalls === 1) await catalogGate;
        }
        return baseCli.restGet(alias, path, options);
      },
    };
    const state = await initializeProgressiveDiscovery({
      cli,
      alias: org.alias,
      org,
      retry,
      apiVersionSelection: { mode: 'latest' },
    });
    let advancing: Promise<unknown> | undefined;
    for (let attempt = 0; attempt < 50 && catalogCalls === 0; attempt += 1) {
      advancing = advanceProgressiveDiscovery(state);
      const settled = await Promise.race([
        advancing.then(() => true),
        new Promise<false>((resolve) => { setTimeout(() => resolve(false), 25); }),
      ]);
      if (!settled) break;
      advancing = undefined;
    }
    expect(catalogCalls).toBeGreaterThanOrEqual(1);
    expect(advancing).toBeDefined();

    restartProgressiveDiscovery(state, ['data-streams'], 'restart-mid-enrichment');
    releaseCatalog();
    await advancing;
    await drain(state);

    const names = progressiveSnapshot(state).dataStreams.map((stream) => stream.apiName);
    expect(names.length).toBeGreaterThan(0);
    expect(new Set(names).size).toBe(names.length);
  });

  it('reports an optional family whose every chain was skipped as partial, not not-started', async () => {
    const badSpacePath = `${base}/data-spaces?limit=100`;
    const cli = fakeCli({
      [badSpacePath]: JSON.stringify({
        records: [{ apiName: 'bad space', label: 'Bad Space', isDefault: true }],
      }),
    });
    const state = await createProgressiveDiscovery({
      cli,
      alias: org.alias,
      org,
      retry,
      apiVersionSelection: { mode: 'latest' },
    });
    await drain(state);
    const snapshot = progressiveSnapshot(state);
    const segments = snapshot.capabilities.find((capability) => capability.family === 'segments');
    expect(snapshot.warnings.some((warning) => warning.code === 'OPTIONAL_TASK_SKIPPED')).toBe(true);
    expect(segments?.status).toBe('partial');
  });

  it('gives an expected-count replay its own page budget', async () => {
    // The server asks for limit=20 but answers 2 rows per page, so reaching
    // the reported total of 100 needs more pages than the first pass cap
    // (ceil(100/20)+10 = 15). The count-gap replay must be able to re-walk
    // pages instead of stopping on its first page.
    const total = 100;
    const perPage = 2;
    const pages: Record<string, string> = {};
    for (let page = 0; page < total / perPage; page += 1) {
      const path = page === 0 ? dloPath : `${dloPath}&pageToken=${page + 1}`;
      const records = Array.from({ length: perPage }, (_, index) => ({
        apiName: `DLO_${String(page * perPage + index).padStart(3, '0')}__dll`,
        fields: [],
      }));
      pages[path] = JSON.stringify({
        records,
        pagination: {
          ...(page < total / perPage - 1 ? { pageToken: String(page + 2) } : {}),
          total,
        },
      });
    }
    const cli = fakeCli(pages);
    const state = await initializeProgressiveDiscovery({
      cli,
      alias: org.alias,
      org,
      retry,
      maxPages: 10,
      apiVersionSelection: { mode: 'latest' },
    });
    await drain(state);

    const dloPageCalls = cli.calls.filter((path) => path === dloPath || path.startsWith(`${dloPath}&pageToken`)).length;
    // First pass stops at the 15-page cap; a replay with its own budget
    // walks another pass instead of stopping after a single page.
    expect(dloPageCalls).toBeGreaterThan(20);
    const snapshot = progressiveSnapshot(state);
    expect(new Set(snapshot.dlos.map((dlo) => dlo.apiName)).size).toBe(snapshot.dlos.length);
  });

  it('does not re-derive relationships when nothing they depend on changed', async () => {
    const state = await createProgressiveDiscovery({
      cli: fakeCli(),
      alias: org.alias,
      org,
      retry,
      apiVersionSelection: { mode: 'latest' },
    });
    await drain(state);
    const derivedAfterDrain = state.relationships;
    expect(state.cachedRelationships).toBeDefined();

    // A recompute triggered by an unrelated family restart reuses the
    // derived edges while the DMO list and both edge sources are unchanged.
    restartProgressiveDiscovery(state, ['data-spaces'], 'restart-spaces');
    expect(state.relationships).toBe(derivedAfterDrain);

    // A new DMO invalidates the cache on the next recompute.
    state.families.dmos.items.push({
      apiName: 'Cache_Probe_DMO__dlm',
      label: 'Cache Probe',
      fields: [],
      provenance: (state.families.dmos.items[0] as { provenance: unknown }).provenance,
    } as never);
    restartProgressiveDiscovery(state, ['data-spaces'], 'restart-spaces-again');
    expect(state.cachedRelationships?.dmoCount).toBe(state.families.dmos.items.length);
    expect(state.relationships).not.toBe(derivedAfterDrain);
  });

  it('interrupts only the families cancelled by a scoped refresh', async () => {
    const state = await initializeProgressiveDiscovery({
      cli: fakeCli(),
      alias: org.alias,
      org,
      retry,
      apiVersionSelection: { mode: 'latest' },
    });
    restartProgressiveDiscovery(state, ['dlos'], 'cancel-dlos');

    interruptProgressiveFamilies(state, ['dlos'], 'page refresh cancelled');

    expect(state.families.dlos.done).toBe(true);
    expect(state.families.dlos.degraded).toBe(true);
    expect(state.families['data-spaces'].done).toBe(false);
    expect(state.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'DISCOVERY_INTERRUPTED', family: 'dlos' }),
    ]));
    expect(state.warnings.some((warning) =>
      warning.code === 'DISCOVERY_INTERRUPTED' && warning.family === 'data-spaces')).toBe(false);
  });

  it('queues every eligible DMO in small batches without a permanent mapping gap', async () => {
    const cli = fakeCli({
      [dmoPath]: JSON.stringify({
        records: dmoNames.map((apiName) => ({
          apiName,
          label: apiName,
          isCustom: true,
          dataSpace: dmoSpaces[apiName],
        })),
      }),
    });
    const state = await createProgressiveDiscovery({
      cli,
      alias: org.alias,
      org,
      retry,
      apiVersionSelection: { mode: 'latest' },
      maxMappingQueries: 1,
    });

    // One task per advance keeps each CLI batch small, but the remaining DMOs
    // stay pending work instead of becoming a terminal gap that needs a resume.
    expect(state.mappings.tasks.map((task) => task.dmoName)).toEqual([dmoNames[0]]);
    expect(isProgressiveDiscoveryActive(state)).toBe(true);

    await drain(state);

    expect(state.mappings.tasks.map((task) => task.dmoName)).toEqual(expect.arrayContaining(dmoNames));
    expect(state.mappings.limitHit).toBe(false);
    expect(state.mappings.tasks.every((task) => task.done && !task.failed)).toBe(true);
    expect(state.warnings.some((warning) => warning.code === 'MAPPING_QUERY_LIMIT')).toBe(false);
    expect(progressiveSnapshot(state).progress?.state).toBe('complete');
  });

  it('settles a mismatched expected count after bounded repair passes', async () => {
    const state = await createProgressiveDiscovery({ cli: fakeCli(), alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    await drain(state);
    const dlos = state.families.dlos;
    dlos.expectedTotal = 999;
    dlos.expectedTotalSource = 'response';
    dlos.countRetries = 2;

    const result = await advanceProgressiveDiscovery(state);

    expect(result.active).toBe(false);
    expect(isProgressiveDiscoveryActive(state)).toBe(false);
    expect(progressiveSnapshot(state).progress?.state).toBe('complete');
    expect(progressiveSnapshot(state).progress?.message).toContain('gaps');
    expect(state.warnings.some((warning) => warning.code === 'EXPECTED_COUNT_MISMATCH')).toBe(true);
  });

  it('terminalizes active cursors after a background interruption', async () => {
    const state = await initializeProgressiveDiscovery({ cli: fakeCli(), alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    interruptProgressiveDiscovery(state, 'test failure');
    const snapshot = progressiveSnapshot(state);

    expect(isProgressiveDiscoveryActive(state)).toBe(false);
    expect(snapshot.progress?.state).toBe('complete');
    expect(snapshot.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'DISCOVERY_INTERRUPTED' }),
    ]));
  });

  it('fetches missing expected counts concurrently, applying them in family order', async () => {
    const dloProbePath = buildExpectedCountPath('dlos', '65.0')!;
    const streamProbePath = buildExpectedCountPath('data-streams', '65.0')!;
    const records = Array.from({ length: 8 }, (_, index) => ({
      apiName: `Unknown_Total_DLO_${String(index + 1).padStart(3, '0')}__dll`,
      fields: [],
    }));
    const cli = fakeCli({
      [dloPath]: JSON.stringify({ records, pagination: { pageToken: '2' } }),
      [`${dloPath}&pageToken=2`]: JSON.stringify({ records: [] }),
      [`${base}/data-streams?limit=10`]: JSON.stringify({
        dataStreams: [{ name: 'Account_Stream', dataLakeObjectInfo: { name: 'Account_DLO__dll' } }],
      }),
    });
    const probePaths = [dloProbePath, streamProbePath];
    let inFlight = 0;
    let maxInFlight = 0;
    const probeCalls: string[] = [];
    const inner = cli.restGet.bind(cli);
    cli.restGet = async (alias, path, options) => {
      const probe = probePaths.includes(path);
      if (probe) {
        probeCalls.push(path);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
      }
      try {
        if (probe) await new Promise((resolve) => setTimeout(resolve, 10));
        return inner(alias, path, options);
      } finally {
        if (probe) inFlight -= 1;
      }
    };
    const state = await createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    await drain(state);

    // Sequential probes could never be in flight together.
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    expect(probeCalls.filter((path) => path === dloProbePath)).toHaveLength(1);
    expect(probeCalls.filter((path) => path === streamProbePath)).toHaveLength(1);
  });

  it('starts the next mapping lookup as soon as a lane frees during an advance', async () => {
    const names = Array.from({ length: 4 }, (_, index) => `Refill_${index}__dlm`);
    const mappingPaths = names.map((name) => buildMappingPath(name, '65.0', 'default'));
    const overrides: Record<string, string> = {
      [dmoPath]: JSON.stringify({
        records: names.map((apiName) => ({
          apiName, label: apiName, isCustom: true, dataSpace: 'default', fields: [],
        })),
      }),
    };
    names.forEach((name, index) => {
      overrides[mappingPaths[index]!] = JSON.stringify({
        records: [{
          apiName: `Map_${index}`,
          sourceObject: `Dlo_${index}__dll`,
          targetObject: name,
          fieldMappings: [{ sourceField: 'Id', targetField: 'Id' }],
        }],
      });
    });
    const cli = fakeCli(overrides);
    let release!: (value: string) => void;
    const blocked = new Promise<string>((resolve) => { release = resolve; });
    const started: string[] = [];
    const inner = cli.restGet.bind(cli);
    cli.restGet = async (alias, path, options) => {
      if (mappingPaths.includes(path)) started.push(path);
      if (path === mappingPaths[0]) return blocked;
      return inner(alias, path, options);
    };
    const pending = createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    // A wave-barrier implementation would not start the fourth lookup until
    // the blocked first lookup finishes.
    await vi.waitFor(() => expect(started).toContain(mappingPaths[3]));
    release(overrides[mappingPaths[0]!]!);
    const state = await pending;

    expect(progressiveSnapshot(state).mappings).toHaveLength(4);
    for (const path of mappingPaths) {
      expect(started.filter((candidate) => candidate === path)).toHaveLength(1);
    }
  });

  it('starts the next relationship lookup as soon as a lane frees during the drain', async () => {
    const names = Array.from({ length: 4 }, (_, index) => `Refill_${index}__dlm`);
    const relationshipPaths = names.map((name) => buildDmoRelationshipsPath(name, '65.0', 'default'));
    const overrides: Record<string, string> = {
      [dloPath]: JSON.stringify({ records: [{ apiName: 'Only_DLO__dll', fields: [] }] }),
      [dmoPath]: JSON.stringify({
        records: names.map((apiName) => ({
          apiName, label: apiName, isCustom: true, dataSpace: 'default', fields: [],
        })),
      }),
    };
    names.forEach((name, index) => {
      overrides[buildMappingPath(name, '65.0', 'default')] = JSON.stringify({
        records: [{
          apiName: `Map_${index}`,
          sourceObject: `Dlo_${index}__dll`,
          targetObject: name,
          fieldMappings: [{ sourceField: 'Id', targetField: 'Id' }],
        }],
      });
    });
    const cli = fakeCli(overrides);
    let release!: (value: string) => void;
    const blocked = new Promise<string>((resolve) => { release = resolve; });
    const started: string[] = [];
    const inner = cli.restGet.bind(cli);
    cli.restGet = async (alias, path, options) => {
      if (relationshipPaths.includes(path)) started.push(path);
      if (path === relationshipPaths[0]) return blocked;
      return inner(alias, path, options);
    };
    const pending = createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    await vi.waitFor(() => expect(started).toContain(relationshipPaths[3]));
    release('');
    const state = await pending;
    await drain(state);

    for (const path of relationshipPaths) {
      expect(started.filter((candidate) => candidate === path)).toHaveLength(1);
    }
    expect(progressiveSnapshot(state).progress?.state).toBe('complete');
  });

  it('starts the core family pages in inventory-path order without serialising the tick', async () => {
    const spacesPath = `${base}/data-spaces?limit=100`;
    const streamsPath = `${base}/data-streams?limit=10`;
    // Inventory path core order (mappings sit between DLOs and DMOs in the
    // path but are per-DMO lookups, so they cannot start before DMOs exist;
    // they drain right after this tick's core pages, as before).
    const coreFirstPages = [spacesPath, streamsPath, dloPath, dmoPath, transformPath];
    const fixturesByPath: Record<string, string> = {
      [spacesPath]: dataSpacesJson,
      [streamsPath]: dataStreamsJson,
      [dloPath]: pagedDlos()[dloPath]!,
      [dmoPath]: dmosJson,
      [transformPath]: dataTransformsJson,
    };
    const cli = fakeCli();
    const inner = cli.restGet.bind(cli);
    const started: string[] = [];
    const resolvers = new Map<string, (value: string) => void>();
    cli.restGet = async (alias, path, options) => {
      if (coreFirstPages.includes(path)) {
        started.push(path);
        return new Promise<string>((resolve) => { resolvers.set(path, resolve); });
      }
      return inner(alias, path, options);
    };
    const pending = createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    // Every core start is issued, in inventory-path order, while none of the
    // pages has resolved: priority orders concurrent starts, it does not
    // serialise them or change the measured first-page sizes above.
    await vi.waitFor(() => expect(started).toEqual(coreFirstPages));
    for (const path of coreFirstPages) resolvers.get(path)!(fixturesByPath[path]!);
    await pending;
    expect(started).toEqual(coreFirstPages);
  });

  it('starts optional families in inventory-path order only after the core settles', async () => {
    const cli = fakeCli();
    const state = await createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    await drain(state);

    const optionalFirstPaths = [
      buildIdentityResolutionPath('65.0', null),
      buildDataGraphMetadataPath('65.0', 'default'),
      buildDataActionPath('65.0', 'default'),
      buildDataActionTargetPath('65.0'),
      `${base}/calculated-insights?batchSize=50&offset=0`,
      buildSegmentPath('65.0', 'default'),
      buildActivationPath('65.0', null),
      buildActivationTargetPath('65.0'),
    ];
    const positions = optionalFirstPaths.map((path) => cli.calls.indexOf(path));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((left, right) => left - right));
    // No optional chain starts before the last core DLO page has been fetched.
    const lastDloPage = `${dloPath}&pageToken=20`;
    expect(cli.calls.indexOf(lastDloPage)).toBeGreaterThanOrEqual(0);
    expect(Math.min(...positions)).toBeGreaterThan(cli.calls.lastIndexOf(lastDloPage));
  });

  it('starts a scoped family refresh in inventory-path order', async () => {
    const cli = fakeCli();
    const state = await createProgressiveDiscovery({ cli, alias: org.alias, org, retry, apiVersionSelection: { mode: 'latest' } });
    await drain(state);

    const callsBefore = cli.calls.length;
    restartProgressiveDiscovery(state, ['dlos', 'mappings', 'data-streams', 'dmos']);
    await advanceProgressiveDiscovery(state);
    const scopedCalls = cli.calls.slice(callsBefore);

    const streamsIndex = scopedCalls.indexOf(`${base}/data-streams?limit=10`);
    const dloIndex = scopedCalls.indexOf(dloPath);
    const dmoIndex = scopedCalls.indexOf(dmoPath);
    expect(streamsIndex).toBeGreaterThanOrEqual(0);
    expect(dloIndex).toBeGreaterThanOrEqual(0);
    expect(dmoIndex).toBeGreaterThanOrEqual(0);
    expect(streamsIndex).toBeLessThan(dloIndex);
    expect(dloIndex).toBeLessThan(dmoIndex);
    // Mappings stay per-DMO lookups in the same advance: the first mapping
    // page starts only after the first restarted DMO page has landed.
    const mappingIndex = scopedCalls.indexOf(buildMappingPath(dmoNames[0]!, '65.0', 'default'));
    expect(mappingIndex).toBeGreaterThan(dmoIndex);
  });
});
