import { describe, expect, it, vi } from 'vitest';
import { buildLineageGraph } from '@dcat/exporters';
import { demoInventory } from '@dcat/test-fixtures';
import type { InventorySnapshot, LiveLookupResponse } from '@dcat/core';
import { buildCaveats, runAsk } from './orchestrator.ts';
import type { AskProgress, AskRunInput } from './orchestrator.ts';
import type { LiveLookupFn, LiveRecord } from './live.ts';
import { askInventoryState } from './snapshotState.ts';
import { loadingSnapshot } from './snapshotState.fixtures.ts';
import type { ToolContext } from './tools.ts';
import { DEFAULT_ASK_SETTINGS } from './types.ts';
import type { LlmProvider, LlmRequest, LlmTurn } from './types.ts';

const usage = { inputTokens: 1_000, outputTokens: 50, cachedInputTokens: 0, cacheWriteTokens: 0 };
const toolTurn = (name: string, input: Record<string, unknown>): LlmTurn => ({ text: '', toolCalls: [{ id: `c_${name}`, name, input }], usage, stopReason: 'tool_use' });
const answerTurn = (text: string): LlmTurn => ({ text, toolCalls: [], usage, stopReason: 'end' });

function scripted(turns: LlmTurn[]) {
  const requests: LlmRequest[] = [];
  const provider: LlmProvider = {
    id: 'anthropic',
    async complete(request) {
      requests.push(structuredClone({ ...request, signal: undefined }));
      return turns[Math.min(requests.length - 1, turns.length - 1)]!;
    },
  };
  return { provider, requests };
}

const DMO_NAME = 'OrderItem_DMO__dlm';
const dmo = demoInventory.dmos.find((entry) => entry.apiName === DMO_NAME)!;
const loading: InventorySnapshot = loadingSnapshot(['dmos', 'mappings'], {
  dmos: demoInventory.dmos.filter((entry) => entry.apiName !== DMO_NAME),
  mappings: [],
});

const lookup: LiveLookupFn = async (request): Promise<LiveLookupResponse> => ({
  kind: request.kind,
  name: request.name,
  source: 'live',
  status: 'ok',
  apiVersion: '65.0',
  retrievedAt: '2026-12-30T00:00:00.000Z',
  truncated: false,
  ...(request.kind === 'dmo' ? { item: dmo } : { items: [] }),
});

function run(provider: LlmProvider, question: string, inventory: InventorySnapshot, overrides: Partial<AskRunInput> = {}, tools: Partial<ToolContext> = {}) {
  return runAsk({
    question,
    inventory,
    mode: 'live',
    provider,
    settings: { ...DEFAULT_ASK_SETTINGS, enabled: true },
    prior: [],
    tools: {
      inventory,
      graph: buildLineageGraph(inventory),
      loadExplanation: async () => null,
      liveLookup: lookup,
      liveRecords: new Map<string, LiveRecord>(),
      ...tools,
    },
    ...overrides,
  });
}

describe('runAsk while the inventory is still loading', () => {
  it('tells the model how much has loaded, in the first message', async () => {
    const { provider, requests } = scripted([answerTurn('Not loaded yet.')]);
    await run(provider, 'What does it contain?', loading);
    const first = requests[0]!.messages[0]!;
    const content = first.role === 'user' ? first.content : '';
    expect(content).toMatch(/Inventory still loading: \d+ of \d+ types of metadata are in \(still loading: .*Mappings/);
    expect(content).toMatch(/exact API name can be read from the org directly/);
  });

  it('answers from a live read, verifies the citation to it, and says so in the caveats', async () => {
    const { provider } = scripted([
      toolTurn('describe_object', { apiName: DMO_NAME }),
      answerTurn(`It is the order item model [[dmo:${DMO_NAME}]]. It also uses [[dmo:Invented__dlm]].`),
    ]);
    const events: AskProgress[] = [];
    const result = await run(provider, `Describe ${DMO_NAME}`, loading, { onProgress: (event) => events.push(event) });

    // The live record is real and cited; the invented one is still rejected.
    const citation = result.report.segments.find((segment) => segment.type === 'citation');
    expect(citation).toMatchObject({ type: 'citation', live: true, text: 'Order Item DMO' });
    expect(citation?.focus).toBeUndefined();
    expect(result.report.rejected).toEqual(['dmo:Invented__dlm']);

    expect(result.trace[0]).toMatchObject({ name: 'describe_object', live: true, isError: false });
    expect(result.timeline.find((entry) => entry.type === 'step')).toMatchObject({ live: true });
    expect(events.find((event) => event.type === 'tool-done')).toMatchObject({ live: true });
    expect(result.snapshot).toMatchObject({ phase: 'loading', liveCount: 1 });
    expect(result.caveats).toEqual(expect.arrayContaining([
      expect.stringMatching(/The inventory was still loading \(\d+ of \d+ types of metadata\)/),
      '1 record was read directly from the org because the snapshot had not loaded it yet.',
      '1 reference could not be verified against the snapshot or a live read and is marked unverified.',
    ]));
  });

  it('does not accept a live citation the tools never returned', async () => {
    const { provider } = scripted([answerTurn(`It is [[dmo:${DMO_NAME}]].`)]);
    const tools: Partial<ToolContext> = {
      liveRecords: new Map([[`dmo:${DMO_NAME}`.toLowerCase(), { kind: 'dmo', apiName: DMO_NAME, label: 'Order Item DMO', retrievedAt: 'x' }]]),
    };
    const result = await run(provider, 'Describe it', loading, {}, tools);
    // A record in the live map but never returned as evidence by a tool in this answer is not verified.
    expect(result.report.verified).toBe(0);
    expect(result.report.rejected).toEqual([`dmo:${DMO_NAME}`]);
  });

  it('checks citations against the freshest snapshot, so a record that arrived mid-answer is not unverifiable', async () => {
    const { provider } = scripted([
      toolTurn('find_objects', { query: 'order item' }),
      answerTurn(`See [[dmo:${DMO_NAME}]].`),
    ]);
    const result = await run(provider, 'Where are order items?', loading, {}, {
      latest: () => ({ inventory: demoInventory, graph: buildLineageGraph(demoInventory) }),
    });
    expect(result.report.verified).toBe(1);
    expect(result.snapshot.phase).toBe('complete');
    expect(result.caveats.join(' ')).not.toMatch(/still loading/);
  });

  it('still says the inventory was loading when a lookup was told so and loading finished before the answer did', async () => {
    let finished = false;
    const turns: Array<LlmTurn | ((request: LlmRequest) => LlmTurn)> = [
      toolTurn('find_objects', { query: 'order item' }),
      () => {
        // Loading completes after the lookup ran and before the model writes its answer.
        finished = true;
        return answerTurn('That record had not loaded yet when I looked.');
      },
    ];
    const requests: LlmRequest[] = [];
    const provider: LlmProvider = {
      id: 'anthropic',
      async complete(request) {
        requests.push(structuredClone({ ...request, signal: undefined }));
        const next = turns[Math.min(requests.length - 1, turns.length - 1)]!;
        return typeof next === 'function' ? next(request) : next;
      },
    };
    const result = await run(provider, 'Where are order items?', loading, {}, {
      latest: () => (finished
        ? { inventory: demoInventory, graph: buildLineageGraph(demoInventory) }
        : { inventory: loading, graph: buildLineageGraph(loading) }),
    });
    expect(result.snapshot.phase).toBe('loading');
    expect(result.caveats.join(' ')).toMatch(/still loading/);
  });

  it('does not mark an answer as made during loading because of a skill or an offered refresh, which read nothing', async () => {
    let finished = false;
    const turns: Array<LlmTurn | ((request: LlmRequest) => LlmTurn)> = [
      toolTurn('suggest_refresh', { targets: ['dmos'] }),
      () => {
        finished = true;
        return toolTurn('find_objects', { query: 'order item' });
      },
      answerTurn('Found it.'),
    ];
    const requests: LlmRequest[] = [];
    const provider: LlmProvider = {
      id: 'anthropic',
      async complete(request) {
        requests.push(structuredClone({ ...request, signal: undefined }));
        const next = turns[Math.min(requests.length - 1, turns.length - 1)]!;
        return typeof next === 'function' ? next(request) : next;
      },
    };
    const result = await run(provider, 'Where are order items?', loading, {}, {
      canRefresh: true,
      latest: () => (finished
        ? { inventory: demoInventory, graph: buildLineageGraph(demoInventory) }
        : { inventory: loading, graph: buildLineageGraph(loading) }),
    });
    // The only lookup that read anything ran after loading finished.
    expect(result.snapshot.phase).toBe('complete');
    expect(result.caveats.join(' ')).not.toMatch(/still loading/);
  });

  it('names what was still missing when it says the inventory was loading', async () => {
    let finished = false;
    const requests: LlmRequest[] = [];
    const provider: LlmProvider = {
      id: 'anthropic',
      async complete(request) {
        requests.push(structuredClone({ ...request, signal: undefined }));
        if (requests.length === 1) return toolTurn('find_objects', { query: 'order item' });
        finished = true;
        return answerTurn('Not loaded then.');
      },
    };
    const result = await run(provider, 'Where are order items?', loading, {}, {
      latest: () => (finished
        ? { inventory: demoInventory, graph: buildLineageGraph(demoInventory) }
        : { inventory: loading, graph: buildLineageGraph(loading) }),
    });
    expect(result.snapshot.phase).toBe('loading');
    expect(result.caveats.join(' ')).toMatch(/still loading/);
  });

  it('stops a lookup that runs out of time instead of leaving its read running', async () => {
    vi.useFakeTimers();
    try {
      let loadSignal: AbortSignal | undefined;
      const stuck = (_transform: unknown, signal?: AbortSignal) => {
        loadSignal = signal;
        return new Promise<never>(() => undefined);
      };
      const { provider } = scripted([toolTurn('explain_transform', { name: 'Enrich_Order_Items__dtm' }), answerTurn('Could not read it.')]);
      const pending = run(provider, 'How is Enrich Order Items built?', demoInventory, {}, { loadExplanation: stuck as ToolContext['loadExplanation'] });
      await vi.advanceTimersByTimeAsync(41_000);
      const result = await pending;
      // The tool was told to stop, so its read does not keep a CLI process busy.
      expect(loadSignal?.aborted).toBe(true);
      expect(result.trace[0]).toMatchObject({ isError: true, summary: 'explain_transform timed out' });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('buildCaveats and the snapshot state', () => {
  const base = { mode: 'live' as const, inventory: demoInventory, trace: [], grounded: true, rejected: 0, stoppedBy: null };

  it('says nothing about loading for a complete snapshot', () => {
    expect(buildCaveats({ ...base, state: askInventoryState(demoInventory, { hasContext: true }), liveCount: 0 })).toEqual([]);
  });

  it('names a family this org will not let the user read, only when the answer used it', () => {
    const snapshot = loadingSnapshot([], {
      capabilities: [
        ...demoInventory.capabilities.filter((capability) => capability.family !== 'segments'),
        { family: 'segments', status: 'forbidden', endpoint: '/ssot/segments', apiVersion: '65.0', message: 'No access', durationMs: 1, itemCount: 0 },
      ],
    });
    snapshot.progress = undefined;
    const state = askInventoryState(snapshot, { hasContext: true });
    const used = [{ id: '1', name: 'get_definition', input: { kind: 'segment' }, summary: '', isError: true, evidence: [] }];
    expect(buildCaveats({ ...base, trace: used, state })).toEqual(expect.arrayContaining([
      expect.stringContaining('does not let you read Segments (forbidden)'),
    ]));
    expect(buildCaveats({ ...base, trace: [], state }).join(' ')).not.toMatch(/Segments/);
  });
});
