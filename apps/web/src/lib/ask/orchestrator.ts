import type { InventorySnapshot } from '@dcat/core';
import { verifyCitations } from './citations.ts';
import type { CitationReport } from './citations.ts';
import { SYSTEM_PROMPT, buildHints, buildUserMessage } from './prompt.ts';
import type { PriorTurn } from './prompt.ts';
import { compressToolResults, estimateRequest } from './tokens.ts';
import { effectiveLimits } from './settings.ts';
import { runTool, toolSpecs } from './tools.ts';
import type { ToolContext } from './tools.ts';
import { addUsage, AskError, EMPTY_USAGE } from './types.ts';
import type { AskSettings, ChatMessage, LlmProvider, LlmUsage, ToolResult } from './types.ts';
import { totalTokens } from './usage.ts';

export interface AskProgress {
  /** 'thought' is the model saying what it is about to check; 'tool' and 'tool-done' bracket one lookup. */
  type: 'asking' | 'thought' | 'tool' | 'tool-done';
  label: string;
  /** Ties a 'tool-done' to its 'tool', since lookups in one step run side by side. */
  id?: string;
  isError?: boolean;
}

/** What happened, in order: the model's own notes and each lookup. Shown live and kept with the answer. */
export type TimelineEntry =
  | { type: 'thought'; text: string }
  | { type: 'step'; id: string; text: string; summary: string; isError: boolean };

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
  timeline: TimelineEntry[];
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
const VERIFY_NUDGE = 'Do not answer from memory. This is about one org: use the tools to read the exact records first, then answer from what they return.';
const MAX_THOUGHT_CHARS = 280;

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

const str = (value: unknown): string => (typeof value === 'string' ? value.trim().slice(0, 60) : '');

/** One plain line for what a lookup is doing, for the live "thinking" view. */
export function describeCall(name: string, input: Record<string, unknown>): string {
  switch (name) {
    case 'find_objects':
      return str(input.query) ? `Searching for "${str(input.query)}"` : `Listing ${str(input.type) || 'objects'}`;
    case 'describe_object':
      return `Reading ${str(input.apiName) || 'an object'}${str(input.fieldQuery) ? ` (fields matching "${str(input.fieldQuery)}")` : ''}`;
    case 'explain_transform':
      return `Reading how ${str(input.name) || 'a transform'} is built${str(input.field) ? ` (field ${str(input.field)})` : ''}`;
    case 'trace_field':
      return `Tracing ${str(input.object)}.${str(input.field)}${input.direction === 'downstream' ? ' forward' : input.direction === 'both' ? ' both ways' : ' back to its sources'}`;
    case 'analyze_impact':
      return `Checking what depends on ${str(input.object)}${str(input.field) ? `.${str(input.field)}` : ''}`;
    case 'get_definition':
      return `Reading the ${input.kind === 'segment' ? 'rule' : 'calculation'} of ${str(input.name)}`;
    case 'list_gaps':
      return 'Checking what is missing from the snapshot';
    default:
      return `Checking ${name.replace(/_/g, ' ')} ${describeInput(input)}`.trim();
  }
}

/** The model's note before a lookup, tidied for display: no citation markup, one line, bounded. */
export function tidyThought(text: string): string {
  const plain = text.replace(/\[\[[^\]]*\]\]/g, '').replace(/[*`#>]/g, '').replace(/\s+/g, ' ').trim();
  return plain.length > MAX_THOUGHT_CHARS ? `${plain.slice(0, MAX_THOUGHT_CHARS - 1)}…` : plain;
}

/**
 * Identifier-like names the answer puts in code formatting that no lookup (and not the question)
 * ever returned. A model that invents a field name tends to do exactly this, so name them.
 */
export function unsupportedNames(answer: string, corpus: string): string[] {
  const haystack = corpus.toLowerCase();
  const found = new Map<string, string>();
  for (const match of answer.matchAll(/`([^`\n]{3,80})`/g)) {
    const name = match[1]!.trim();
    if (!/^[A-Za-z_][\w.]*$/.test(name)) continue;
    // Plain words and short tokens are not names; underscores, dots, or inner capitals are.
    if (!/[_.]/.test(name) && !/[a-z][A-Z]/.test(name)) continue;
    if (!haystack.includes(name.toLowerCase()) && !found.has(name.toLowerCase())) found.set(name.toLowerCase(), name);
  }
  return [...found.values()].slice(0, 5);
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
  unsupported?: string[];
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
  if (args.unsupported && args.unsupported.length > 0) {
    caveats.push(`These names in the answer did not appear in any lookup, so check them before relying on them: ${args.unsupported.join(', ')}.`);
  }
  if (args.stoppedBy === 'tool-rounds') caveats.push('The assistant reached its lookup limit before it could check everything.');
  if (args.stoppedBy === 'input-budget') caveats.push('Stopped early to stay within the input token limit you set. Ask about one object or transform at a time.');
  if (args.stoppedBy === 'session-budget') caveats.push('Stopped early because this session reached the token budget you set. Raise it in Settings to continue.');
  if (args.stoppedBy === 'output-limit') caveats.push('The answer was cut off at the output token limit you set.');
  if (args.stoppedBy === 'refusal') caveats.push('The provider declined to answer this request.');
  return caveats;
}

/** A question that names a known record, or uses the words people use about a Data 360 model. */
function looksLikeOrgQuestion(question: string, inventory: InventorySnapshot): boolean {
  if (buildHints(question, inventory, 1).length > 0) return true;
  return /\b(transform|field|segment|audience|insight|kpi|mapping|stream|dlo|dmo|lineage|impact|filter|join|calculated|calculate|source|depends?|breaks?)\b/i.test(question);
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
  const timeline: TimelineEntry[] = [];
  // Everything the lookups returned, for checking that names in the answer are real.
  let corpus = `${input.question} ${input.prior.map((turn) => `${turn.question} ${turn.answer}`).join(' ')}`;
  let nudgedToVerify = false;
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
    // A model that answers an org question without looking anything up is guessing. Ask once for it
    // to check first; this costs one request and is the cheapest accuracy gain there is.
    if (turn.toolCalls.length === 0 && !finalRound && !nudgedToVerify && trace.length === 0 && looksLikeOrgQuestion(input.question, inventory)) {
      nudgedToVerify = true;
      messages = [...messages, { role: 'assistant', content: turn.text.trim() || '(no lookup yet)', toolCalls: [] }, { role: 'user', content: VERIFY_NUDGE }];
      input.onProgress?.({ type: 'thought', label: 'Checking the records before answering…' });
      continue;
    }
    if (turn.toolCalls.length === 0 || finalRound) {
      answer = turn.text;
      if (turn.stopReason === 'max_tokens') stoppedBy = 'output-limit';
      else if (!finalRound) stoppedBy = null;
      break;
    }

    // Whatever the model said before calling tools is its reasoning out loud. Show it as it happens.
    const thought = tidyThought(turn.text);
    if (thought) {
      timeline.push({ type: 'thought', text: thought });
      input.onProgress?.({ type: 'thought', label: thought });
    }
    messages = [...messages, { role: 'assistant', content: turn.text, toolCalls: turn.toolCalls, raw: turn.raw }];
    const batch = turn.toolCalls.slice(0, MAX_CALLS_PER_TURN);
    const results: ToolResult[] = await Promise.all(batch.map(async (call) => {
      ensureActive(signal);
      if (call.malformed) {
        trace.push({ id: call.id, name: call.name, input: {}, summary: `${call.name}: arguments were not valid`, isError: true, evidence: [] });
        timeline.push({ type: 'step', id: call.id, text: describeCall(call.name, {}), summary: `${call.name}: arguments were not valid`, isError: true });
        return { callId: call.id, name: call.name, content: JSON.stringify({ error: 'The arguments were not valid JSON. Call the tool again with a JSON object.' }), isError: true };
      }
      const doing = describeCall(call.name, call.input);
      input.onProgress?.({ type: 'tool', label: doing, id: call.id });
      const outcome = await timeoutAfter(
        runTool(call.name, call.input, input.tools),
        TOOL_TIMEOUT_MS,
        { content: JSON.stringify({ error: 'The lookup timed out.' }), evidence: [], isError: true, summary: `${call.name} timed out` },
      );
      for (const ref of outcome.evidence) evidence.add(ref.toLowerCase());
      corpus += ` ${outcome.content}`;
      trace.push({ id: call.id, name: call.name, input: call.input, summary: outcome.summary, isError: outcome.isError, evidence: outcome.evidence });
      timeline.push({ type: 'step', id: call.id, text: doing, summary: outcome.summary, isError: outcome.isError });
      input.onProgress?.({ type: 'tool-done', label: outcome.summary, id: call.id, isError: outcome.isError });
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
    timeline,
    usage,
    calls,
    stoppedBy,
    grounded,
    caveats: buildCaveats({ mode: input.mode, inventory, trace, grounded, rejected: report.rejected.length, stoppedBy, unsupported: unsupportedNames(text, corpus) }),
  };
}

export { totalTokens };
