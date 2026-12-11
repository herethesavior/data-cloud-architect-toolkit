import { describe, expect, it } from 'vitest';
import { CliError } from '@dcat/salesforce-cli';
import { demoOrgs } from '@dcat/test-fixtures';
import { classifyRestFailure } from './capabilities.ts';
import { extractHttpStatus, fetchCollection, isTransientRestFailure } from './discover.ts';
import type { RestClient } from './discover.ts';
import {
  buildActivationPath,
  buildActivationTargetPath,
  buildDataActionPath,
  buildDmoRelationshipsPath,
  buildFamilyPath,
  buildSegmentPath,
  DATA_SPACE_PAGE_SIZE,
  DATA_STREAM_PAGE_SIZE,
  DLO_PAGE_SIZE,
  DMO_PAGE_SIZE,
  RELATIONSHIP_REQUEST_PAGE_SIZE,
  SEGMENT_PAGE_SIZE,
} from './endpoints.ts';

const org = demoOrgs[0]!;
const base = 'services/data/v65.0/ssot';
const functionalityNotEnabled = JSON.stringify([{
  message: 'This feature is not currently enabled for this user type or org: [CdpDataSpace]',
  errorCode: 'FUNCTIONALITY_NOT_ENABLED',
}]);

describe('REST failure classification', () => {
  it('extracts CLI-style status codes and classifies failures conservatively', () => {
    expect(extractHttpStatus('Exited with code 403.')).toBe(403);
    expect(extractHttpStatus('status: 404')).toBe(404);
    expect(extractHttpStatus('no status here')).toBeNull();
    expect(classifyRestFailure(extractHttpStatus('Exited with code 403.'), 'Exited with code 403.').status).toBe('forbidden');
    expect(classifyRestFailure(null, 'user not found for this org').status).toBe('error');
    expect(classifyRestFailure(null, 'endpoint not found').status).toBe('unsupported');
    // Bare Salesforce errorCodes (no numeric status survives the adapter) are
    // still endpoint-level answers, not generic failures.
    expect(classifyRestFailure(null, 'NOT_FOUND: The requested resource does not exist').status).toBe('unsupported');
    expect(classifyRestFailure(null, 'FORBIDDEN: The requested resource is not accessible').status).toBe('forbidden');
    expect(classifyRestFailure(null, 'INSUFFICIENT_ACCESS: Insufficient access').status).toBe('forbidden');
    expect(classifyRestFailure(null, `Salesforce CLI command failed: FUNCTIONALITY_NOT_ENABLED: ${functionalityNotEnabled}`).status)
      .toBe('unsupported');
    // Caller cancellation reuses the TIMEOUT code but is never transient:
    // retrying it would fail families the user simply stopped.
    expect(isTransientRestFailure(new CliError('TIMEOUT', 'Salesforce CLI command was cancelled.'))).toBe(false);
    expect(isTransientRestFailure(new CliError('TIMEOUT', 'Salesforce CLI command timed out after 90000 ms.'))).toBe(true);
  });

  it('keeps transient server failures transient even when the text says "unsupported"', () => {
    // A 5xx/429 whose body merely contains the word "unsupported" is not an
    // unavailable endpoint: it must stay retryable instead of terminal.
    expect(classifyRestFailure(500, '500 Server Error: unsupported media type; try again').status).toBe('error');
    expect(classifyRestFailure(429, '429 Too Many Requests: unsupported quota').status).toBe('error');
    expect(classifyRestFailure(400, '400 Bad Request: unsupported parameter').status).toBe('error');
    expect(classifyRestFailure(408, '408 Request Timeout: unsupported operation').status).toBe('error');
    expect(isTransientRestFailure(new Error('500 Server Error: unsupported media type; try again'))).toBe(true);
    expect(isTransientRestFailure(new Error('429 Too Many Requests: unsupported quota'))).toBe(true);
    // Endpoint-level answers keep their terminal meaning.
    expect(classifyRestFailure(404, '404 Not Found').status).toBe('unsupported');
    expect(classifyRestFailure(null, 'unknown endpoint').status).toBe('unsupported');
    expect(classifyRestFailure(null, 'NOT_FOUND: The requested resource does not exist').status).toBe('unsupported');
    expect(classifyRestFailure(403, `FUNCTIONALITY_NOT_ENABLED: ${functionalityNotEnabled}`).status).toBe('unsupported');
  });
  it('extracts HTTP statuses defensively from CLI error text', () => {
    expect(extractHttpStatus('ERROR running api request rest: status code 403 Forbidden')).toBe(403);
    expect(extractHttpStatus('ERROR running api request rest: (404) Not Found')).toBe(404);
    expect(extractHttpStatus('ERROR: 500 Server Error')).toBe(500);
    expect(extractHttpStatus('429 Too Many Requests')).toBe(429);
    expect(extractHttpStatus('503 Service Unavailable')).toBe(503);
    expect(extractHttpStatus('network failure')).toBeNull();
  });
});

describe('measured page sizes: request-count table (Phase A6.1)', () => {
  const FAMILIES = [
    { family: 'data-spaces', pageSize: DATA_SPACE_PAGE_SIZE },
    { family: 'dlos', pageSize: DLO_PAGE_SIZE },
    { family: 'data-streams', pageSize: DATA_STREAM_PAGE_SIZE },
  ] as const;

  function syntheticCli(total: number, withTotal: boolean): { calls: string[]; restGet: RestClient['restGet'] } {
    const calls: string[] = [];
    return {
      calls,
      restGet: async (_alias, path) => {
        calls.push(path);
        const url = new URL(path, 'https://dcat.local');
        const offset = Number(url.searchParams.get('offset') ?? 0);
        const limit = Number(url.searchParams.get('limit') ?? 1);
        const records = Array.from(
          { length: Math.max(0, Math.min(limit, total - offset)) },
          (_, index) => ({ apiName: `Row_${offset + index}` }),
        );
        const hasMore = offset + records.length < total;
        return JSON.stringify({
          records,
          ...(withTotal ? { totalSize: total } : {}),
          ...(hasMore
            ? { nextPageUrl: `/services/data/v65.0${url.pathname.replace(/^\/services\/data\/v[\d.]+/, '')}?limit=${limit}&offset=${offset + records.length}` }
            : {}),
        });
      },
    };
  }

  it.each([0, 10, 50, 100, 500, 1000, 10000])('token families: %i rows uses ceil(N/pageSize) requests', async (total) => {
    for (const { family, pageSize } of FAMILIES) {
      const cli = syntheticCli(total, true);
      const fetched = await fetchCollection(cli, org.alias, buildFamilyPath(family, '65.0'), family, 5);
      const apiNames = fetched.entries.map((entry) => (entry as { apiName: string }).apiName);
      expect(apiNames, family).toHaveLength(total);
      expect(new Set(apiNames).size, family).toBe(total);
      expect(cli.calls, family).toHaveLength(Math.max(1, Math.ceil(total / pageSize)));
      expect(fetched.warnings, family).toEqual([]);
    }
  });

  it.each([0, 10, 50, 100, 500, 1000, 10000])('DMOs: %i rows uses floor(N/25)+1 requests (no total, short page ends)', async (total) => {
    const cli = syntheticCli(total, false);
    // DMOs expose no total, so the scaled cap cannot apply; the default
    // 1,000-page floor already covers 401 pages at limit=25.
    const fetched = await fetchCollection(cli, org.alias, buildFamilyPath('dmos', '65.0'), 'dmos', 1000, DMO_PAGE_SIZE);
    const apiNames = fetched.entries.map((entry) => (entry as { apiName: string }).apiName);
    expect(apiNames).toHaveLength(total);
    expect(new Set(apiNames).size).toBe(total);
    expect(cli.calls).toHaveLength(Math.floor(total / DMO_PAGE_SIZE) + 1);
    expect(fetched.warnings).toEqual([]);
  });

  it.each([0, 10, 50, 100, 500, 1000, 10000])('relationships: %i rows uses ceil(N/200) requests', async (total) => {
    const cli = syntheticCli(total, true);
    const path = buildDmoRelationshipsPath('Account_DMO__dlm', '65.0', 'default');
    const fetched = await fetchCollection(cli, org.alias, path, 'relationships', 5, RELATIONSHIP_REQUEST_PAGE_SIZE, true);
    expect(fetched.entries).toHaveLength(total);
    expect(cli.calls).toHaveLength(Math.max(1, Math.ceil(total / RELATIONSHIP_REQUEST_PAGE_SIZE)));
    expect(fetched.warnings).toEqual([]);
  });

  function syntheticSegmentCli(rowsBySpace: Record<string, number>): { calls: string[]; restGet: RestClient['restGet'] } {
    const calls: string[] = [];
    return {
      calls,
      restGet: async (_alias, path) => {
        calls.push(path);
        const url = new URL(path, 'https://dcat.local');
        const space = url.searchParams.get('dataspace') ?? 'default';
        const offset = Number(url.searchParams.get('offset') ?? 0);
        const batchSize = Number(url.searchParams.get('batchSize') ?? SEGMENT_PAGE_SIZE);
        const total = rowsBySpace[space] ?? 0;
        const records = Array.from(
          { length: Math.max(0, Math.min(batchSize, total - offset)) },
          (_, index) => ({ apiName: `Segment_${space}_${offset + index}`, dataSpace: space }),
        );
        return JSON.stringify({ segments: records, totalSize: total, batchSize, offset });
      },
    };
  }

  it.each([0, 10, 50, 100, 500, 1000, 10000])('segments: %i rows in one space uses max(1, ceil(N/50)) requests', async (total) => {
    const cli = syntheticSegmentCli({ default: total });
    const fetched = await fetchCollection(
      cli, org.alias, buildSegmentPath('65.0', 'default'), 'segments', 1000, SEGMENT_PAGE_SIZE,
    );
    expect(fetched.entries).toHaveLength(total);
    expect(cli.calls).toHaveLength(Math.max(1, Math.ceil(total / SEGMENT_PAGE_SIZE)));
    expect(fetched.warnings).toEqual([]);
  });

  function syntheticOffsetCli(total: number, envelopeKey: string): { calls: string[]; restGet: RestClient['restGet'] } {
    const calls: string[] = [];
    return {
      calls,
      restGet: async (_alias, path) => {
        calls.push(path);
        const url = new URL(path, 'https://dcat.local');
        const offset = Number(url.searchParams.get('offset') ?? 0);
        const batchSize = Number(url.searchParams.get('batchSize') ?? 50);
        const records = Array.from(
          { length: Math.max(0, Math.min(batchSize, total - offset)) },
          (_, index) => ({ id: `row-${offset + index}`, name: `Row ${offset + index}` }),
        );
        return JSON.stringify({ [envelopeKey]: records, batchSize, offset });
      },
    };
  }

  it.each([0, 10, 50, 100, 500, 1000, 10000])('activations/targets: %i rows uses floor(N/50)+1 requests (no total)', async (total) => {
    const activations = syntheticOffsetCli(total, 'activations');
    const fetchedActivations = await fetchCollection(
      activations, org.alias, buildActivationPath('65.0', null), 'activations', 1000, 50,
    );
    expect(fetchedActivations.entries).toHaveLength(total);
    expect(activations.calls).toHaveLength(Math.floor(total / 50) + 1);

    const targets = syntheticOffsetCli(total, 'activationTargets');
    const fetchedTargets = await fetchCollection(
      targets, org.alias, buildActivationTargetPath('65.0'), 'activation-targets', 1000, 50,
    );
    expect(fetchedTargets.entries).toHaveLength(total);
    expect(targets.calls).toHaveLength(Math.floor(total / 50) + 1);
  });

  it('segments: OUTPUT_LIMIT above 10 rows steps the ladder down, retries the same offset, and loses no rows', async () => {
    const total = 38;
    const calls: string[] = [];
    const cli: RestClient = {
      restGet: async (_alias, path) => {
        calls.push(path);
        const url = new URL(path, 'https://dcat.local');
        const offset = Number(url.searchParams.get('offset') ?? 0);
        const batchSize = Number(url.searchParams.get('batchSize') ?? SEGMENT_PAGE_SIZE);
        if (batchSize > 10) {
          throw new CliError('COMMAND_FAILED', 'Salesforce CLI output exceeded the safe size limit');
        }
        const records = Array.from(
          { length: Math.max(0, Math.min(batchSize, total - offset)) },
          (_, index) => ({ apiName: `Segment_L${offset + index}`, dataSpace: 'default' }),
        );
        return JSON.stringify({ segments: records, totalSize: total, batchSize, offset });
      },
    };

    const fetched = await fetchCollection(
      cli, org.alias, buildSegmentPath('65.0', 'default'), 'segments', 1000, SEGMENT_PAGE_SIZE,
    );
    expect(fetched.entries).toHaveLength(total);
    expect(new Set(fetched.entries.map((entry) => (entry as { apiName: string }).apiName)).size).toBe(total);
    // Exactly one reduction notice for the whole family.
    expect(fetched.warnings).toEqual([
      'Page size was reduced after a response was too large or timed out; loading continues with smaller pages.',
    ]);
    // 50 and 25 overflowed at offset 0; 10 succeeded there and beyond.
    const sizes = calls.map((path) => new URL(path, 'https://dcat.local').searchParams.get('batchSize'));
    const offsets = calls.map((path) => new URL(path, 'https://dcat.local').searchParams.get('offset'));
    expect(sizes.slice(0, 3)).toEqual(['50', '25', '10']);
    expect(offsets.slice(0, 3)).toEqual(['0', '0', '0']);
  });

  it('segments: reports 38 but returns 37 rows across pages (count-gap scenario)', async () => {
    const cli: RestClient = {
      restGet: async (_alias, path) => {
        const url = new URL(path, 'https://dcat.local');
        const offset = Number(url.searchParams.get('offset') ?? 0);
        const batchSize = Number(url.searchParams.get('batchSize') ?? SEGMENT_PAGE_SIZE);
        // 37 records exist; the envelope reports 38.
        const records = Array.from(
          { length: Math.max(0, Math.min(batchSize, 37 - offset)) },
          (_, index) => ({ apiName: `Seg_G${offset + index}`, dataSpace: 'default' }),
        );
        return JSON.stringify({ segments: records, totalSize: 38, batchSize, offset });
      },
    };
    const fetched = await fetchCollection(
      cli, org.alias, buildSegmentPath('65.0', 'default'), 'segments', 1000, SEGMENT_PAGE_SIZE,
    );
    expect(fetched.entries).toHaveLength(37);
  });

  it('segments: a three-space org walks every space exactly once', async () => {
    const cli = syntheticSegmentCli({ default: 10, sales_space: 60, support_space: 5 });
    const merged: unknown[] = [];
    for (const space of ['default', 'sales_space', 'support_space']) {
      const fetched = await fetchCollection(
        cli, org.alias, buildSegmentPath('65.0', space), 'segments', 1000, SEGMENT_PAGE_SIZE,
      );
      merged.push(...fetched.entries);
    }
    expect(merged).toHaveLength(75);
    // 10 -> 1 page, 60 -> 2 pages, 5 -> 1 page.
    expect(cli.calls).toHaveLength(4);
  });

  it('segments: a two-space org walks each space once and merges every row', async () => {
    const cli = syntheticSegmentCli({ default: 30, sales_space: 70 });
    const merged: unknown[] = [];
    for (const space of ['default', 'sales_space']) {
      const fetched = await fetchCollection(
        cli, org.alias, buildSegmentPath('65.0', space), 'segments', 1000, SEGMENT_PAGE_SIZE,
      );
      merged.push(...fetched.entries);
    }
    expect(merged).toHaveLength(100);
    // 30 rows fit one page; 70 rows need two. No chain is replayed.
    expect(cli.calls).toHaveLength(3);
  });

  function syntheticActionCli(total: number, serverPageSize: number | null): { calls: string[]; restGet: RestClient['restGet'] } {
    const calls: string[] = [];
    return {
      calls,
      restGet: async (_alias, path) => {
        calls.push(path);
        const url = new URL(path, 'https://dcat.local');
        const offset = Number(url.searchParams.get('offset') ?? 0);
        const take = serverPageSize === null ? total : Math.min(serverPageSize, Math.max(0, total - offset));
        const rows = Array.from(
          { length: Math.max(0, take) },
          (_, index) => ({ developerName: `Action_${offset + index}`, dataActionStatus: 'Active' }),
        );
        const hasMore = serverPageSize !== null && offset + rows.length < total;
        return JSON.stringify({
          dataActions: rows,
          currentPageUrl: path,
          ...(hasMore
            ? { nextPageUrl: `/services/data/v65.0/ssot/data-actions?offset=${offset + rows.length}` }
            : {}),
        });
      },
    };
  }

  it.each([0, 10, 50, 100, 500, 1000])('data actions (non-paging server): %i rows uses exactly 1 request', async (total) => {
    const cli = syntheticActionCli(total, null);
    const fetched = await fetchCollection(cli, org.alias, buildDataActionPath('65.0', null), 'data-actions', 1000);
    expect(fetched.entries).toHaveLength(total);
    expect(cli.calls).toHaveLength(1);
    expect(fetched.warnings).toEqual([]);
  });

  it.each([0, 10, 50, 100, 500, 1000])('data actions (server paging at 20): %i rows uses ceil(N/20) requests', async (total) => {
    const cli = syntheticActionCli(total, 20);
    const fetched = await fetchCollection(cli, org.alias, buildDataActionPath('65.0', null), 'data-actions', 1000);
    expect(fetched.entries).toHaveLength(total);
    expect(cli.calls).toHaveLength(Math.max(1, Math.ceil(total / 20)));
  });

  it('data actions: an empty first response carrying nextPageUrl stops after one request', async () => {
    const calls: string[] = [];
    const cli: RestClient = {
      restGet: async (_alias, path) => {
        calls.push(path);
        return JSON.stringify({
          dataActions: [],
          nextPageUrl: '/services/data/v65.0/ssot/data-actions?offset=20',
        });
      },
    };
    const fetched = await fetchCollection(cli, org.alias, buildDataActionPath('65.0', null), 'data-actions', 1000);
    expect(fetched.entries).toHaveLength(0);
    expect(calls).toHaveLength(1);
    expect(fetched.warnings.some((warning) => warning.startsWith('Salesforce returned an empty page'))).toBe(true);
  });

  it('completes a 10,000-row family past the old 1,000-page cap when the page size shrank', async () => {
    // With limit=1 pages a 10,000-row token family needs 10,000 pages; the
    // scaled cap (ceil(10000/1)+10) must not cut it off at the floor of 5.
    const cli = syntheticCli(500, true);
    const fetched = await fetchCollection(
      cli, org.alias, `${base}/data-lake-objects?limit=1`, 'dlos', 5,
    );
    expect(fetched.entries).toHaveLength(500);
    expect(cli.calls.length).toBeGreaterThan(100);
  });
});
