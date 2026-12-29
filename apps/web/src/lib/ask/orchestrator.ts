import type { InventorySnapshot } from '@dcat/core';
import { verifyCitations } from './citations.ts';
import type { CitationReport } from './citations.ts';
import { SYSTEM_PROMPT, buildUserMessage } from './prompt.ts';
import type { PriorTurn } from './prompt.ts';
import { compressToolResults, estimateRequest } from './tokens.ts';
import { effectiveLimits } from './settings.ts';
import { runTool, toolSpecs } from './tools.ts';
import type { ToolContext } from './tools.ts';
import { addUsage, AskError, EMPTY_USAGE } from './types.ts';
import type { AskSettings, ChatMessage, LlmProvider, LlmUsage, ToolResult } from './types.ts';
import { totalTokens } from './usage.ts';

export interface AskProgress {
  type: 'asking' | 'tool' | 'tool-done';
  label: string;
}

export interface ToolTraceEntry {
  id: string;
  name: string;
  input: Record<string, unknown>;
  summary: string;
  isError: boolean;
  evidence: string[];
}

export type StoppedBy = 'tool-rounds' | 'input-budget' | 'session-budget' | 'output-limit' | 'refusal' | null;

export interface AskResult {
  question: string;
  /** The model's text, with [[kind:apiName]] citations still in it. */
  answer: string;
  report: CitationReport;
  trace: ToolTraceEntry[];
  usage: LlmUsage;
  /** Requests made to the provider for this question. */
  calls: number;
  stoppedBy: StoppedBy;
  /** At least one lookup returned evidence. */
  grounded: boolean;
  /** Plain-language limits, added by DCAT in code rather than left to the model. */
  caveats: string[];
}

export interface AskRunInput {
  question: string;
  inventory: InventorySnapshot;
  mode: 'demo' | 'live';
  provider: LlmProvider;
  settings: AskSettings;
  prior: readonly PriorTurn[];
  tools: ToolContext;
  /** Tokens already used this session, for the session budget. */
  sessionUsed?: number;
  signal?: AbortSignal;
  onProgress?: (event: AskProgress) => void;
}

const MAX_CALLS_PER_TURN = 6;
const TOOL_TIMEOUT_MS = 20_000;
const FINAL_NUDGE = 'You have used all your lookups. Answer now using only the evidence above, and say what is missing.';

function timeoutAfter<T>(promise: Promise<T>, ms: number, onTimeout: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(onTimeout), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function describeInput(input: Record<string, unknown>): string {
  return Object.values(input).filter((value) => typeof value === 'string' || typeof value === 'number').join(' · ').slice(0, 80);
}

function incompleteFamilies(inventory: InventorySnapshot): string[] {
  return inventory.capabilities
    .filter((capability) => capability.status === 'partial' || capability.status === 'error')
    .map((capability) => capability.family);
}

export function buildCaveats(args: {
  mode: 'demo' | 'live';
  inventory: InventorySnapshot;
  trace: readonly ToolTraceEntry[];
  grounded: boolean;
  rejected: number;
  stoppedBy: StoppedBy;
}): string[] {
  const caveats: string[] = [];
  if (!args.grounded) caveats.push('No metadata lookup supported this answer, so treat it as unverified.');
  if (args.mode === 'demo') caveats.push('This answer is about the sample inventory, not a live org.');
  const incomplete = incompleteFamilies(args.inventory);
  if (incomplete.length > 0) {
    caveats.push(`Some metadata is incomplete (${incomplete.slice(0, 4).join(', ')}), so this answer may be missing detail.`);
  }
  const failed = args.trace.filter((entry) => entry.isError).length;
  if (failed > 0) caveats.push(`${failed} lookup${failed === 1 ? '' : 's'} could not be completed, so the answer may be incomplete.`);
  if (args.rejected > 0) {
    caveats.push(`${args.rejected} reference${args.rejected === 1 ? '' : 's'} could not be verified against the snapshot and ${args.rejected === 1 ? 'is' : 'are'} marked unverified.`);
  }
  if (args.stoppedBy === 'tool-rounds') caveats.push('The assistant reached its lookup limit before it could check everything.');
  if (args.stoppedBy === 'input-budget') caveats.push('Stopped early to stay within the input token limit you set. Ask about one object or transform at a time.');
  if (args.stoppedBy === 'session-budget') caveats.push('Stopped early because this session reached the token budget you set. Raise it in Settings to continue.');
  if (args.stoppedBy === 'output-limit') caveats.push('The answer was cut off at the output token limit you set.');
  if (args.stoppedBy === 'refusal') caveats.push('The provider declined to answer this request.');
  return caveats;
}

function ensureActive(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new AskError('aborted', 'Stopped.');
}

/**
 * Answer one question. The loop is bounded three ways: tool rounds, input
 * tokens per request, and a session budget, so a single question cannot run
 * away. Tools run locally; only their small results reach the provider.
 */
export async function runAsk(input: AskRunInput): Promise<AskResult> {
  const { settings, inventory, provider, signal } = input;
  if (settings.sessionTokenBudget > 0 && (input.sessionUsed ?? 0) >= settings.sessionTokenBudget) {
    throw new AskError(
      'budget',
      'This session has reached the token budget you set.',
      'Raise the session budget in Settings, or reload the page to start a new session.',
    );
  }

  const specs = toolSpecs();
  let messages: ChatMessage[] = [{ role: 'user', content: buildUserMessage(input.question, inventory, input.prior) }];
  const evidence = new Set<string>();
  const trace: ToolTraceEntry[] = [];
  let usage: LlmUsage = { ...EMPTY_USAGE };
  let calls = 0;
  let answer = '';
  let stoppedBy: StoppedBy = null;

  const limits = effectiveLimits(settings);
  for (let round = 1; round <= limits.toolRounds + 1; round += 1) {
    ensureActive(signal);
    const finalRound = round > limits.toolRounds;
    if (finalRound) {
      stoppedBy = 'tool-rounds';
      messages = [...messages, { role: 'user', content: FINAL_NUDGE }];
    }
    // The last round keeps the definitions (the history holds tool calls, which providers
    // reject without them) but forbids calling any.
    const tools = specs;
    const toolChoice = finalRound ? ('none' as const) : undefined;

    let estimate = estimateRequest(SYSTEM_PROMPT, tools, messages);
    if (estimate > settings.maxInputTokens) {
      messages = compressToolResults(messages, 1);
      estimate = estimateRequest(SYSTEM_PROMPT, tools, messages);
    }
    if (estimate > settings.maxInputTokens) {
      stoppedBy = 'input-budget';
      break;
    }

    // The budget is checked before every request, not only before the question: a question can make
    // several requests, and each may be large, so a check at the start alone can be exceeded many times over.
    if (settings.sessionTokenBudget > 0 && (input.sessionUsed ?? 0) + totalTokens(usage) >= settings.sessionTokenBudget) {
      stoppedBy = 'session-budget';
      break;
    }

    input.onProgress?.({ type: 'asking', label: round === 1 ? 'Reading your question…' : 'Working out the answer…' });
    let turn;
    try {
      turn = await provider.complete({ system: SYSTEM_PROMPT, tools, toolChoice, messages, maxOutputTokens: limits.outputTokens, effort: settings.effort, signal });
    } catch (error) {
      // Stop is not a failure, whatever shape the SDK's abort error takes.
      if (signal?.aborted) throw new AskError('aborted', 'Stopped.');
      throw error;
    }
    calls += 1;
    usage = addUsage(usage, turn.usage);

    if (turn.stopReason === 'refusal') {
      stoppedBy = 'refusal';
      answer = turn.text;
      break;
    }
    if (turn.toolCalls.length === 0 || finalRound) {
      answer = turn.text;
      if (turn.stopReason === 'max_tokens') stoppedBy = 'output-limit';
      else if (!finalRound) stoppedBy = null;
      break;
    }

    messages = [...messages, { role: 'assistant', content: turn.text, toolCalls: turn.toolCalls, raw: turn.raw }];
    const batch = turn.toolCalls.slice(0, MAX_CALLS_PER_TURN);
    const results: ToolResult[] = await Promise.all(batch.map(async (call) => {
      ensureActive(signal);
      if (call.malformed) {
        trace.push({ id: call.id, name: call.name, input: {}, summary: `${call.name}: arguments were not valid`, isError: true, evidence: [] });
        return { callId: call.id, name: call.name, content: JSON.stringify({ error: 'The arguments were not valid JSON. Call the tool again with a JSON object.' }), isError: true };
      }
      input.onProgress?.({ type: 'tool', label: `Checking ${call.name.replace(/_/g, ' ')} ${describeInput(call.input)}`.trim() });
      const outcome = await timeoutAfter(
        runTool(call.name, call.input, input.tools),
        TOOL_TIMEOUT_MS,
        { content: JSON.stringify({ error: 'The lookup timed out.' }), evidence: [], isError: true, summary: `${call.name} timed out` },
      );
      for (const ref of outcome.evidence) evidence.add(ref.toLowerCase());
      trace.push({ id: call.id, name: call.name, input: call.input, summary: outcome.summary, isError: outcome.isError, evidence: outcome.evidence });
      input.onProgress?.({ type: 'tool-done', label: outcome.summary });
      return { callId: call.id, name: call.name, content: outcome.content, isError: outcome.isError };
    }));
    // A provider needs a result for every call it made, including ones we skipped.
    for (const skipped of turn.toolCalls.slice(MAX_CALLS_PER_TURN)) {
      results.push({ callId: skipped.id, name: skipped.name, content: JSON.stringify({ error: 'Too many lookups in one step. Ask for fewer at a time.' }), isError: true });
    }
    messages = [...messages, { role: 'tool', results }];
  }

  const text = answer.trim()
    || (stoppedBy === 'session-budget'
      ? 'I stopped because this session reached the token budget you set. Raise it in Settings to keep going.'
      : 'I could not finish an answer within the limits you set. Try asking about one object or transform at a time.');
  const report = verifyCitations(text, inventory, evidence);
  // A lookup that succeeded counts, even one with no record to cite (such as a completeness check).
  const grounded = trace.some((entry) => !entry.isError);
  return {
    question: input.question,
    answer: text,
    report,
    trace,
    usage,
    calls,
    stoppedBy,
    grounded,
    caveats: buildCaveats({ mode: input.mode, inventory, trace, grounded, rejected: report.rejected.length, stoppedBy }),
  };
}

export { totalTokens };
