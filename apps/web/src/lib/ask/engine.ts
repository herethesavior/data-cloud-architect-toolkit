import type { FetchQueryOptions, QueryClient } from '@tanstack/react-query';
import type { InventorySnapshot, LiveLookupResponse, TransformBundle } from '@dcat/core';
import { buildLineageGraph } from '@dcat/exporters';
import type { LineageGraph } from '@dcat/exporters';
import { api } from '../api.ts';
import { isHosted } from '../hosted.ts';
import { transformBundleQueryKey } from '../useTransforms.ts';
import type { WorkspaceContext } from '../workspace.ts';
import { resolveRef } from './citations.ts';
import { keyStore } from './keyStore.ts';
import { API_NAME, kindFromSuffix, LIVE_CONCURRENCY, LIVE_LOOKUPS_PER_QUESTION } from './live.ts';
import type { LiveLookupFn, LiveRecord, LiveRequest } from './live.ts';
import { assistantStatus } from './readiness.ts';
import { runAsk } from './orchestrator.ts';
import type { AskProgress, AskResult } from './orchestrator.ts';
import type { PriorTurn } from './prompt.ts';
import { createProvider } from './providers/index.ts';
import { withRequestLog } from './requestLog.ts';
import { skillStore } from './skills/store.ts';
import { askInventoryState, LIVE_FAMILY, mayStillArrive } from './snapshotState.ts';
import type { AskInventoryState } from './snapshotState.ts';
import { AskError } from './types.ts';
import type { AskSettings, LlmUsage } from './types.ts';
import { getSessionUsage, recordUsage, totalTokens, withUsageRecording } from './usage.ts';

/** Lineage is derived once per snapshot, not once per question. */
const graphs = new WeakMap<InventorySnapshot, LineageGraph>();
function graphFor(inventory: InventorySnapshot): LineageGraph {
  let graph = graphs.get(inventory);
  if (!graph) {
    graph = buildLineageGraph(inventory);
    graphs.set(inventory, graph);
  }
  return graph;
}

/** Why the assistant cannot run here, or null when it can. */
export function unavailableReason(settings: AskSettings): AskError | null {
  if (isHosted()) {
    return new AskError(
      'hosted',
      'The assistant is available when you run DCAT on your own computer.',
      'The hosted site cannot call your AI provider. Run `npx -y @dcat-toolkit/dcat@latest` and open http://127.0.0.1:3847.',
    );
  }
  if (!settings.enabled) return new AskError('not-enabled', 'The assistant is paused.', 'Resume it in Settings.');
  // Defence in depth: the UI gates this too, but no request goes out before a provider is connected.
  if (assistantStatus(settings) !== 'ready') return new AskError('no-key', 'Connect a model first.', 'Add your provider and API key on Home or in Settings.');
  return null;
}

export interface AskQuestionArgs {
  question: string;
  /** The snapshot when the question was asked (a placeholder before the first batch arrives). */
  inventory: InventorySnapshot;
  /** How much of the org had loaded when the question was asked. */
  state?: AskInventoryState;
  context: WorkspaceContext;
  queryClient: QueryClient;
  settings: AskSettings;
  prior: readonly PriorTurn[];
  /** The name of a skill the person picked for this question. Ignored unless that skill is on and approved. */
  skillName?: string;
  signal?: AbortSignal;
  onProgress?: (event: AskProgress) => void;
}

/** The query key under which a live read is cached for the workspace that asked. */
export function liveQueryKey(contextId: string, request: LiveRequest): readonly unknown[] {
  return ['live', contextId, request.kind, request.name.toLowerCase(), request.dataspace?.toLowerCase() ?? ''];
}

/**
 * Fetch through the query cache, but let one question's Stop cancel the read.
 * A read that another view started (and still wants) is only detached from, never cancelled.
 */
export async function fetchUntilStopped<T>(
  queryClient: QueryClient,
  options: FetchQueryOptions<T, Error, T, readonly unknown[]> & { queryKey: readonly unknown[] },
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) throw new Error('aborted');
  const startedHere = queryClient.getQueryState(options.queryKey)?.fetchStatus !== 'fetching';
  const pending = queryClient.fetchQuery(options);
  let onAbort: () => void = () => undefined;
  const stopped = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      if (startedHere) void queryClient.cancelQueries({ queryKey: options.queryKey, exact: true });
      reject(new Error('aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([pending, stopped]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

const LIVE_STALE_MS = 60_000;

/**
 * Live reads for one question. A repeat of a read that is cached or already
 * running is free; a new read counts against the question's allowance and waits
 * for one of the few slots, so a runaway model cannot queue up a CLI process per step.
 */
export function createLiveLookup(args: {
  queryClient: QueryClient;
  context: WorkspaceContext;
  apiVersion: () => string | null | undefined;
}): LiveLookupFn {
  const { queryClient, context } = args;
  let started = 0;
  let running = 0;
  // The same read asked twice in one step (a batch of tool calls) is one read, not two allowances.
  const sameQuestion = new Map<string, Promise<LiveLookupResponse>>();
  const waiting: (() => void)[] = [];

  const release = () => {
    running -= 1;
    waiting.shift()?.();
  };
  const acquire = async (signal: AbortSignal): Promise<void> => {
    if (running < LIVE_CONCURRENCY) {
      running += 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const turn = () => {
        running += 1;
        resolve();
      };
      waiting.push(turn);
      signal.addEventListener('abort', () => {
        const index = waiting.indexOf(turn);
        if (index !== -1) waiting.splice(index, 1);
        reject(new Error('aborted'));
      }, { once: true });
    });
  };

  const read = async (request: LiveRequest, signal: AbortSignal): Promise<LiveLookupResponse> => {
    if (!context.alias || context.mode !== 'live') throw new Error('Live lookups need a connected org.');
    const queryKey = liveQueryKey(context.contextId, request);
    const state = queryClient.getQueryState(queryKey);
    const free = state?.fetchStatus === 'fetching'
      || (state?.status === 'success' && Date.now() - state.dataUpdatedAt < LIVE_STALE_MS);
    const options = {
      queryKey,
      queryFn: ({ signal: querySignal }: { signal: AbortSignal }) => api.liveMetadata(context.alias!, request.kind, request.name, {
        signal: querySignal,
        apiVersion: args.apiVersion() ?? null,
        dataspace: request.dataspace ?? null,
      }),
      staleTime: LIVE_STALE_MS,
      // A read that failed or timed out is not repeated by the cache: the second attempt would hold one of the few
      // read slots after the question has already moved on.
      retry: false as const,
    };
    if (free) return fetchUntilStopped(queryClient, options, signal);

    if (started >= LIVE_LOOKUPS_PER_QUESTION) throw new Error('This question has used its live lookups.');
    started += 1;
    await acquire(signal);
    try {
      return await fetchUntilStopped(queryClient, options, signal);
    } finally {
      release();
    }
  };

  return (request, signal) => {
    const key = JSON.stringify(liveQueryKey(context.contextId, request));
    const existing = sameQuestion.get(key);
    if (existing) return existing;
    const created = read(request, signal).finally(() => {
      if (sameQuestion.get(key) === created) sameQuestion.delete(key);
    });
    sameQuestion.set(key, created);
    return created;
  };
}

/**
 * Start the live reads a question will almost certainly need, now, so they run
 * while the model reads the question. A name with a known suffix (`__dlm`,
 * `__dll`, `__cio`) that the snapshot lacks, in a family that is still loading,
 * is worth reading at once: the first lookup the model asks for then finds it
 * already running (the query cache joins it) instead of starting a seconds-long
 * CLI read from scratch. At most two reads, and never a read the snapshot or
 * the family's state makes pointless.
 */
export function startLivePrefetch(
  question: string,
  inventory: InventorySnapshot,
  state: AskInventoryState,
  lookup: LiveLookupFn | undefined,
  signal: AbortSignal | undefined,
): void {
  if (!lookup || !signal) return;
  const requests: LiveRequest[] = [];
  const seen = new Set<string>();
  for (const match of question.matchAll(/\b[A-Za-z][A-Za-z0-9_]*__(?:dlm|dll|cio)\b/g)) {
    const name = match[0];
    const kind = kindFromSuffix(name);
    if (!kind || !API_NAME.test(name) || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    if (resolveRef(inventory, { kind, apiName: name })) continue;
    if (!mayStillArrive(state, LIVE_FAMILY[kind])) continue;
    requests.push({ kind, name });
    if (kind === 'dmo' && mayStillArrive(state, 'mappings')) requests.push({ kind: 'mappings-for-dmo', name });
  }
  for (const request of requests.slice(0, 2)) {
    // A prefetch that fails or is stopped is not an error: the tool will try again if the model asks.
    void lookup(request, signal).catch(() => undefined);
  }
}

export async function askQuestion(args: AskQuestionArgs): Promise<AskResult> {
  const unavailable = unavailableReason(args.settings);
  if (unavailable) throw unavailable;
  const key = await keyStore.get();
  const provider = withUsageRecording(withRequestLog(await createProvider(args.settings, key), args.settings.model));
  const { inventory, context, queryClient } = args;
  const inventoryKey = ['inventory', context.contextId] as const;
  const startState = args.state ?? askInventoryState(inventory, { hasContext: true });

  /** The freshest snapshot: loading keeps adding records while a question is answered. */
  const latest = () => {
    const current = queryClient.getQueryData<InventorySnapshot>(inventoryKey) ?? inventory;
    // The lineage graph is built only when a tool asks for it, and once per snapshot: during loading every batch is
    // a new snapshot, and most lookups never touch the graph.
    return { inventory: current, get graph() { return graphFor(current); } };
  };
  const liveRecords = new Map<string, LiveRecord>();
  const liveLookup = context.mode === 'live' && context.alias && !isHosted()
    ? createLiveLookup({ queryClient, context, apiVersion: () => latest().inventory.apiVersion })
    : undefined;
  startLivePrefetch(args.question, inventory, startState, liveLookup, args.signal);
  // Only skills that are on and approved reach the model. Read at the moment of asking, so turning one off applies at once.
  // If the skills layer fails for any reason, the question is still answered, without skills.
  const skills = await skillStore.active().catch(() => []);

  return runAsk({
    question: args.question,
    inventory,
    state: startState,
    mode: context.mode,
    provider,
    settings: args.settings,
    prior: args.prior,
    skills,
    chosenSkill: args.skillName,
    sessionUsed: totalTokens(getSessionUsage()),
    signal: args.signal,
    onProgress: args.onProgress,
    tools: {
      inventory,
      graph: graphFor(inventory),
      latest,
      liveLookup,
      liveRecords,
      canRefresh: context.mode === 'live' && !isHosted() && Boolean(context.alias),
      loadExplanation: async (transform, signal) => {
        const id = transform.id ?? transform.apiName;
        const apiVersion = latest().inventory.apiVersion;
        // A bundle the Transform view already loaded has the explanation: no new read.
        const loaded = queryClient.getQueryData<TransformBundle>(transformBundleQueryKey(context.contextId, apiVersion, id));
        if (loaded?.explanation) return loaded.explanation;
        if (!context.alias) return null;
        // Otherwise read only the definition, ahead of background loading, and keep it under its own key:
        // it has no run history, so it must not stand in for the full bundle the Transform view shows.
        const bundle = await fetchUntilStopped<TransformBundle>(
          queryClient,
          {
            queryKey: ['live', context.contextId, 'transform-explanation', apiVersion ?? 'none', id.toLowerCase()],
            queryFn: ({ signal: querySignal }) => api.transformBundle(context.alias!, id, { signal: querySignal, apiVersion, forQuestion: true }),
            staleTime: LIVE_STALE_MS,
            retry: false,
          },
          signal ?? new AbortController().signal,
        );
        return bundle.explanation ?? null;
      },
    },
  });
}

export interface ConnectionTest {
  ok: boolean;
  message: string;
  hint: string | null;
  usage: LlmUsage | null;
}

/** One tiny request (about 20 tokens) to prove the key, model, and address work. */
export async function testConnection(settings: AskSettings): Promise<ConnectionTest> {
  try {
    const key = await keyStore.get();
    const provider = await createProvider(settings, key);
    const turn = await provider.complete({
      system: 'Reply with the single word OK.',
      tools: [],
      messages: [{ role: 'user', content: 'Connection test.' }],
      maxOutputTokens: 16,
    });
    recordUsage(turn.usage);
    return { ok: true, message: `Connected. ${settings.model} answered.`, hint: null, usage: turn.usage };
  } catch (error) {
    if (error instanceof AskError) return { ok: false, message: error.message, hint: error.hint, usage: null };
    return { ok: false, message: 'The connection test failed.', hint: null, usage: null };
  }
}

