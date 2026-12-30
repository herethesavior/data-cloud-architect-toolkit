import type { InventorySnapshot } from '@dcat/core';
import { verifyCitations } from './citations.ts';
import type { CitationReport } from './citations.ts';
import { SYSTEM_PROMPT, buildHints, buildUserMessage } from './prompt.ts';
import type { PriorTurn } from './prompt.ts';
import { compressToolResults, estimateRequest } from './tokens.ts';
import { effectiveLimits } from './settings.ts';
import { runTool, toolSpecs, toolTimeoutMs } from './tools.ts';
import type { ToolContext } from './tools.ts';
import { askInventoryState } from './snapshotState.ts';
import type { AskInventoryState, AskPhase } from './snapshotState.ts';
import type { LiveRecord } from './live.ts';
import type { RefreshProposal } from './refreshPlan.ts';
import { skillUseFor, wrapSkillContent } from './skills/format.ts';
import type { SkillUse } from './skills/format.ts';
import type { SkillRecord } from './skills/types.ts';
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
  /** On 'tool-done': the result was read from the org rather than from the snapshot. */
  live?: boolean;
}

/** What happened, in order: the model's own notes and each lookup. Shown live and kept with the answer. */
export type TimelineEntry =
  | { type: 'thought'; text: string }
  | { type: 'step'; id: string; text: string; summary: string; isError: boolean; live?: boolean };

export interface ToolTraceEntry {
  id: string;
  name: string;
  input: Record<string, unknown>;
  summary: string;
  isError: boolean;
  evidence: string[];
  /** Read from the org itself, not from the snapshot. */
  live?: boolean;
}

/** What the answer could see: the freshest snapshot a lookup read, and how much of it had arrived. */
export interface AnswerSnapshot {
  generatedAt: string | null;
  phase: AskPhase;
  doneFamilies: number;
  totalFamilies: number;
  /** Records read live from the org because the snapshot had not loaded them yet. */
  liveCount: number;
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
  snapshot: AnswerSnapshot;
  /** A refresh the assistant offered. The panel shows a confirm button; nothing has run. */
  proposal?: RefreshProposal;
  /** Skills that guided this answer. A skill shapes how the assistant works and writes, never what the org contains. */
  skillsUsed?: SkillUse[];
}

export interface AskRunInput {
  question: string;
  inventory: InventorySnapshot;
  mode: 'demo' | 'live';
  provider: LlmProvider;
  settings: AskSettings;
  prior: readonly PriorTurn[];
  tools: ToolContext;
  /** How much of the org had loaded when the question was asked. Worked out from the snapshot when omitted. */
  state?: AskInventoryState;
  /** Skills the person has turned on and approved. They make the use_skill tool available. */
  skills?: readonly SkillRecord[];
  /** A skill the person picked for this question: its text goes in with the question, with no tool round to load it. */
  chosenSkill?: string;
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

function timeoutAfter<T>(promise: Promise<T>, ms: number, onTimeout: T, onExpire?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      // Tell the work to stop, so a lookup that ran out of time does not keep a CLI process busy.
      onExpire?.();
      resolve(onTimeout);
    }, ms);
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
    case 'org_overview':
      return 'Summarising the whole org';
    case 'health_check':
      return input.focus === 'unused' ? 'Looking for objects nothing uses' : input.focus === 'stale' ? 'Looking for stale streams and transforms' : 'Checking for problems, stale and unused objects';
    case 'suggest_refresh':
      return 'Preparing a refresh for you to confirm';
    case 'use_skill':
      return str(input.file) ? `Reading ${str(input.file)} from the skill ${str(input.name)}` : `Following the skill ${str(input.name) || 'you turned on'}`;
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

/** Metadata families the tools a question used actually read, for the "this org will not let you read X" note. */
function familiesTouched(trace: readonly ToolTraceEntry[]): Set<string> {
  const touched = new Set<string>();
  for (const entry of trace) {
    if (entry.name === 'describe_object') ['dlos', 'dmos', 'mappings'].forEach((family) => touched.add(family));
    else if (entry.name === 'explain_transform') touched.add('data-transforms');
    else if (entry.name === 'get_definition') touched.add(entry.input.kind === 'segment' ? 'segments' : 'calculated-insights');
  }
  return touched;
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
  /** What the snapshot looked like at the end of the answer. Omitted when unknown. */
  state?: AskInventoryState;
  /** Records read live from the org because the snapshot did not have them yet. */
  liveCount?: number;
  /** Skills that guided the answer. */
  skills?: readonly SkillUse[];
}): string[] {
  const caveats: string[] = [];
  if (!args.grounded) caveats.push('No metadata lookup supported this answer, so treat it as unverified.');
  if (args.mode === 'demo') caveats.push('This answer is about the sample inventory, not a live org.');
  const loading = args.state && (args.state.phase === 'loading' || args.state.phase === 'discovering');
  if (loading && args.state) {
    const progress = args.state.totalFamilies > 0 ? ` (${args.state.doneFamilies} of ${args.state.totalFamilies} types of metadata)` : '';
    caveats.push(`The inventory was still loading${progress}, so this answer may miss records that had not arrived yet.`);
  }
  if (args.liveCount && args.liveCount > 0) {
    caveats.push(`${args.liveCount} record${args.liveCount === 1 ? ' was' : 's were'} read directly from the org because the snapshot had not loaded ${args.liveCount === 1 ? 'it' : 'them'} yet.`);
  }
  const incomplete = incompleteFamilies(args.inventory);
  if (!loading && incomplete.length > 0) {
    caveats.push(`Some metadata is incomplete (${incomplete.slice(0, 4).join(', ')}), so this answer may be missing detail.`);
  }
  const touched = familiesTouched(args.trace);
  const blocked = (args.state?.unreadable ?? []).filter((entry) => touched.has(entry.family));
  if (blocked.length > 0) {
    caveats.push(`This org does not let you read ${blocked.slice(0, 3).map((entry) => `${entry.label} (${entry.status})`).join(', ')}, so this answer cannot include them.`);
  }
  const failed = args.trace.filter((entry) => entry.isError).length;
  if (failed > 0) caveats.push(`${failed} lookup${failed === 1 ? '' : 's'} could not be completed, so the answer may be incomplete.`);
  if (args.rejected > 0) {
    caveats.push(`${args.rejected} reference${args.rejected === 1 ? '' : 's'} could not be verified against ${args.liveCount ? 'the snapshot or a live read' : 'the snapshot'} and ${args.rejected === 1 ? 'is' : 'are'} marked unverified.`);
  }
  if (args.unsupported && args.unsupported.length > 0) {
    caveats.push(`These names in the answer did not appear in any lookup, so check them before relying on them: ${args.unsupported.join(', ')}.`);
  }
  const own = (args.skills ?? []).filter((skill) => skill.source === 'imported');
  if (own.length > 0) {
    caveats.push(`This answer followed ${own.length === 1 ? 'your skill' : 'your skills'} ${own.map((skill) => `"${skill.name}"`).join(', ')}. Skills shape how the assistant works and writes, not what your org contains.`);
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
  // An exact API name is an org question even before the snapshot can resolve it.
  if (/\b[A-Za-z][A-Za-z0-9_]*__(?:dlm|dll|cio)\b/.test(question)) return true;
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

  const skills = input.skills ?? [];
  const specs = toolSpecs(skills);
  // Records read live during this question. The same map is handed to the tools so they can add to it.
  const liveRecords = input.tools.liveRecords ?? new Map<string, LiveRecord>();
  // Refreshes offered during this question; the same array is handed to the tools.
  const proposals: RefreshProposal[] = input.tools.proposals ?? [];
  const skillsLoaded = new Set<string>();
  const skillUses: SkillUse[] = [];
  const toolContext: ToolContext = { ...input.tools, liveRecords, proposals, skills, skillsLoaded, skillUses };
  const startState = input.state ?? askInventoryState(inventory, { hasContext: true });
  const timeline: TimelineEntry[] = [];
  // A skill the person picked goes in with the question, so no round is spent loading it. It is one of the
  // skills that are on and approved: anything else is ignored rather than trusted.
  const chosen = input.chosenSkill ? skills.find((skill) => skill.name === input.chosenSkill) : undefined;
  if (chosen) {
    skillsLoaded.add(chosen.name);
    skillUses.push(skillUseFor(chosen, true));
    timeline.push({ type: 'step', id: `skill:${chosen.name}`, text: `Following the skill ${chosen.name}`, summary: `Following the skill ${chosen.name} (you chose it)`, isError: false });
  }
  let messages: ChatMessage[] = [{
    role: 'user',
    content: buildUserMessage(input.question, inventory, input.prior, startState, chosen ? wrapSkillContent(chosen) : undefined),
  }];
  const evidence = new Set<string>();
  const trace: ToolTraceEntry[] = [];
  // Everything the lookups returned, for checking that names in the answer are real.
  let corpus = `${input.question} ${input.prior.map((turn) => `${turn.question} ${turn.answer}`).join(' ')}`;
  let nudgedToVerify = false;
  // The least loaded the inventory was when a lookup actually ran. A lookup that was told "that has not loaded yet" is part of
  // the answer even if loading finishes before the answer does, so the answer must not claim it saw a complete inventory.
  // (A question that only began during loading, but whose lookups all saw a complete one, is not marked.)
  // Assigned inside the lookup callbacks below, so it is typed here rather than inferred from null.
  let seenLoading = null as AskInventoryState | null;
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
    if (turn.toolCalls.length === 0 && !finalRound && !nudgedToVerify && trace.every((entry) => entry.name === 'use_skill') && looksLikeOrgQuestion(input.question, inventory)) {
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
      // Each lookup has its own signal: it stops when the question is stopped and also when it runs out of time.
      // Only a lookup that reads the inventory or the org can be told "that has not loaded yet"; loading a skill or
      // offering a refresh says nothing about how much of the inventory an answer saw.
      if (call.name !== 'use_skill' && call.name !== 'suggest_refresh') {
        const atCall = askInventoryState(input.tools.latest?.().inventory ?? inventory, { hasContext: true });
        if ((atCall.phase === 'loading' || atCall.phase === 'discovering') && (!seenLoading || atCall.doneFamilies < seenLoading.doneFamilies)) seenLoading = atCall;
      }
      const callController = new AbortController();
      const stopCall = () => callController.abort();
      if (signal?.aborted) stopCall();
      else signal?.addEventListener('abort', stopCall, { once: true });
      let outcome;
      try {
        outcome = await timeoutAfter(
          runTool(call.name, call.input, toolContext, callController.signal),
          toolTimeoutMs(call.name, TOOL_TIMEOUT_MS),
          { content: JSON.stringify({ error: 'The lookup timed out.' }), evidence: [], isError: true, summary: `${call.name} timed out` },
          stopCall,
        );
      } catch (error) {
        if (signal?.aborted) throw new AskError('aborted', 'Stopped.');
        throw error;
      }
      // The listener stays on the question's signal until the question ends: a read that outlived its tool
      // (it took longer than the tool would wait) is still stopped when the person presses Stop.
      for (const ref of outcome.evidence) evidence.add(ref.toLowerCase());
      // A skill's words are guidance, not facts about the org: names a skill mentions do not count as seen in a lookup.
      if (call.name !== 'use_skill') corpus += ` ${outcome.content}`;
      trace.push({ id: call.id, name: call.name, input: call.input, summary: outcome.summary, isError: outcome.isError, evidence: outcome.evidence, ...(outcome.live ? { live: true } : {}) });
      timeline.push({ type: 'step', id: call.id, text: doing, summary: outcome.summary, isError: outcome.isError, ...(outcome.live ? { live: true } : {}) });
      input.onProgress?.({ type: 'tool-done', label: outcome.summary, id: call.id, isError: outcome.isError, ...(outcome.live ? { live: true } : {}) });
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
  // Loading keeps adding records while a question is answered. Check the answer against the freshest
  // snapshot, so a record that arrived mid-answer is not reported as unverifiable.
  const finalInventory = input.tools.latest?.().inventory ?? inventory;
  const endState = askInventoryState(finalInventory, { hasContext: true });
  const finishedLoading = endState.phase !== 'loading' && endState.phase !== 'discovering';
  const finalState: AskInventoryState = seenLoading && finishedLoading
    ? {
      ...endState,
      phase: seenLoading.phase,
      doneFamilies: seenLoading.doneFamilies,
      totalFamilies: seenLoading.totalFamilies,
      // What was still missing then, so the loading note names it, not nothing.
      pending: seenLoading.pending,
      pendingFamilies: seenLoading.pendingFamilies,
    }
    : endState;
  const report = verifyCitations(text, finalInventory, evidence, liveRecords);
  // A lookup that succeeded counts, even one with no record to cite (such as a completeness check).
  // Loading a skill reads nothing from the org, so it never counts as having checked anything.
  const grounded = trace.some((entry) => entry.name !== 'use_skill' && !entry.isError);
  const liveCount = new Set(liveRecords.keys()).size;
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
    caveats: buildCaveats({
      mode: input.mode,
      inventory: finalInventory,
      trace,
      grounded,
      rejected: report.rejected.length,
      stoppedBy,
      unsupported: unsupportedNames(text, corpus),
      state: finalState,
      liveCount,
      skills: skillUses,
    }),
    ...(proposals[0] ? { proposal: proposals[0] } : {}),
    ...(skillUses.length > 0 ? { skillsUsed: skillUses } : {}),
    snapshot: {
      generatedAt: finalState.generatedAt,
      phase: finalState.phase,
      doneFamilies: finalState.doneFamilies,
      totalFamilies: finalState.totalFamilies,
      liveCount,
    },
  };
}

export { totalTokens };
