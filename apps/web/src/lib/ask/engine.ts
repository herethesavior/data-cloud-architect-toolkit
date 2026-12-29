import type { QueryClient } from '@tanstack/react-query';
import type { DataTransform, InventorySnapshot } from '@dcat/core';
import { buildLineageGraph } from '@dcat/exporters';
import type { LineageGraph } from '@dcat/exporters';
import { isHosted } from '../hosted.ts';
import { transformBundleQueryOptions } from '../useTransforms.ts';
import type { WorkspaceContext } from '../workspace.ts';
import { keyStore } from './keyStore.ts';
import { assistantStatus } from './readiness.ts';
import { runAsk } from './orchestrator.ts';
import type { AskProgress, AskResult } from './orchestrator.ts';
import type { PriorTurn } from './prompt.ts';
import { createProvider } from './providers/index.ts';
import { withRequestLog } from './requestLog.ts';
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
  inventory: InventorySnapshot;
  context: WorkspaceContext;
  queryClient: QueryClient;
  settings: AskSettings;
  prior: readonly PriorTurn[];
  signal?: AbortSignal;
  onProgress?: (event: AskProgress) => void;
}

export async function askQuestion(args: AskQuestionArgs): Promise<AskResult> {
  const unavailable = unavailableReason(args.settings);
  if (unavailable) throw unavailable;
  const key = await keyStore.get();
  const provider = withUsageRecording(withRequestLog(await createProvider(args.settings, key), args.settings.model));
  const { inventory, context, queryClient } = args;

  return runAsk({
    question: args.question,
    inventory,
    mode: context.mode,
    provider,
    settings: args.settings,
    prior: args.prior,
    sessionUsed: totalTokens(getSessionUsage()),
    signal: args.signal,
    onProgress: args.onProgress,
    tools: {
      inventory,
      graph: graphFor(inventory),
      loadExplanation: async (transform: DataTransform) => {
        const bundle = await queryClient.fetchQuery(
          transformBundleQueryOptions({ context, id: transform.id ?? transform.apiName, apiVersion: inventory.apiVersion }),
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
