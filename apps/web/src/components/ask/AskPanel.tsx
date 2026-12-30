import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { InventorySnapshot } from '@dcat/core';
import { answerPlainText, parseAnswerBlocks } from '../../lib/ask/answerBlocks.ts';
import { askQuestion } from '../../lib/ask/engine.ts';
import type { AskProgress, AskResult, AnswerSnapshot } from '../../lib/ask/orchestrator.ts';
import { ThinkingView } from './ThinkingView.tsx';
import type { LiveEntry } from './ThinkingView.tsx';
import type { PriorTurn } from '../../lib/ask/prompt.ts';
import { assistantStatus } from '../../lib/ask/readiness.ts';
import { currentAskSettings } from '../../lib/ask/settings.ts';
import { planRefresh, parseRefreshCommand } from '../../lib/ask/refreshPlan.ts';
import type { RefreshProposal } from '../../lib/ask/refreshPlan.ts';
import { askInventoryState, placeholderSnapshot } from '../../lib/ask/snapshotState.ts';
import type { AskInventoryState } from '../../lib/ask/snapshotState.ts';
import { parseSkillCommand } from '../../lib/ask/skills/command.ts';
import { useSkills } from '../../lib/ask/skills/useSkills.ts';
import { AskError } from '../../lib/ask/types.ts';
import { useAskSettings } from '../../lib/ask/useAskSettings.ts';
import { describeUsage, formatTokens, totalTokens, useSessionUsage } from '../../lib/ask/usage.ts';
import { useInventoryActions } from '../../lib/inventoryActions.tsx';
import { safeDateText } from '../../lib/inventory.ts';
import type { FocusObject } from '../../lib/objectDetail.ts';
import type { WorkspaceContext } from '../../lib/workspace.ts';
import type { Page } from '../../navigation.ts';
import { Icon } from '../Icon.tsx';
import { Badge, Button, CopyButton } from '../ui/index.ts';
import { AnswerView } from './AnswerView.tsx';
import { AskComposer } from './AskComposer.tsx';
import { AskSetup } from './AskSetup.tsx';
import { RefreshProposalCard } from './RefreshProposalCard.tsx';
import type { RefreshCardState } from './RefreshProposalCard.tsx';

interface AskPanelProps {
  /** Null before an org is chosen. */
  context: WorkspaceContext | null;
  /** Null until the first batch of the inventory arrives. */
  inventory: InventorySnapshot | null;
  /** How much of the org has loaded. Worked out from the inventory when omitted. */
  state?: AskInventoryState;
  onNavigate: (page: Page) => void;
  onFocusObject?: (target: FocusObject) => void;
}

const MAX_QUESTION = 1_000;
const MAX_HISTORY = 3;

/** Starter questions built from what this snapshot actually contains. */
export function suggestQuestions(inventory: InventorySnapshot | null, state?: AskInventoryState): string[] {
  if (state && (state.phase === 'discovering' || state.phase === 'error' || state.phase === 'no-org')) {
    return state.phase === 'discovering' ? ['What has loaded so far?'] : [];
  }
  if (!inventory) return [];
  const suggestions: string[] = [];
  // What someone who has just inherited an org asks first. Only when there is something to summarise.
  if (inventory.dlos.length + inventory.dmos.length + inventory.dataStreams.length + inventory.dataTransforms.length > 0) {
    suggestions.push('Give me an overview of this org', 'What looks broken, stale or unused?');
  }
  const transform = inventory.dataTransforms.find((candidate) => (candidate.fieldFlow?.length ?? 0) > 0);
  if (transform) suggestions.push(`How is ${transform.label ?? transform.apiName} built?`);
  const flow = transform?.fieldFlow?.find((link) => link.kind === 'derived' || link.kind === 'aggregate');
  if (flow) suggestions.push(`Where does ${flow.toField} in ${flow.toObject} come from?`);
  const insight = (inventory.calculatedInsights ?? []).find((candidate) => candidate.expression || (candidate.fields ?? []).length > 0);
  if (insight) suggestions.push(`How is ${insight.label ?? insight.apiName} calculated?`);
  const segment = (inventory.segments ?? []).find((candidate) => candidate.criteriaText);
  if (segment) suggestions.push(`Who is in the ${segment.displayName ?? segment.apiName} audience?`);
  const model = inventory.dmos[0];
  if (model) suggestions.push(`What would break if I change ${model.label ?? model.apiName}?`);
  // While loading, the first thing worth asking is what has arrived. The model reads that from a list of gaps.
  if (state?.phase === 'loading') return [...suggestions.slice(0, 3), 'What has loaded so far?'];
  return suggestions.slice(0, 4);
}

/** What the empty box suggests: built from this org's own records, never a fixed example. */
export function askPlaceholder(state: AskInventoryState, suggestions: readonly string[]): string {
  switch (state.phase) {
    case 'no-org': return 'Connect an org to ask about its Data 360 metadata';
    case 'error': return 'The inventory could not be loaded yet';
    case 'discovering': return 'Still loading your org. You can already ask about an object by its exact API name.';
    default: {
      const example = suggestions.find((suggestion) => suggestion !== 'What has loaded so far?');
      return example ? `Ask anything, for example: ${example}` : "Ask anything about this org's data model";
    }
  }
}

/** One plain sentence under the heading about what the assistant can see right now. Null when everything is in. */
export function describeAskState(state: AskInventoryState): { tone: 'info' | 'warning'; text: string } | null {
  switch (state.phase) {
    case 'discovering':
      return { tone: 'info', text: 'Loading the inventory. You can ask right away: an object you name by its exact API name is read straight from your org.' };
    case 'loading': {
      const progress = state.totalFamilies > 0 ? `${state.doneFamilies} of ${state.totalFamilies} types of metadata are in` : 'Part of the metadata is in';
      return { tone: 'info', text: `Still loading: ${progress}. Answers may miss records that have not arrived yet. An exact API name is read straight from your org.` };
    }
    case 'partial': {
      const blocked = state.unreadable.slice(0, 3).map((entry) => `${entry.label} (${entry.status})`);
      const parts = [
        state.message ?? (state.pending.length > 0 ? `${state.pending.slice(0, 3).join(', ')} did not load in full.` : null),
        blocked.length > 0 ? `This user cannot read ${blocked.join(', ')}.` : null,
      ].filter(Boolean);
      return parts.length > 0 ? { tone: 'warning', text: `${parts.join(' ')} Answers may be incomplete.` } : null;
    }
    case 'empty':
      return { tone: 'info', text: 'This org has no Data 360 objects yet, so there is nothing to ask about. Load or refresh the inventory once it has some.' };
    case 'error':
      // The reason and the retry button are in the panel just below, so this only says what it means for Ask.
      return { tone: 'warning', text: 'The inventory did not load, so there is nothing to ask about yet. Use Try again below.' };
    default:
      return null;
  }
}

/** Failures the user fixes by reconnecting the model. */
const RECONNECT_ERRORS = new Set(['no-key', 'auth', 'model', 'provider']);

/** Plain words for what an answer was based on, from the snapshot it actually read. */
export function describeAnswerSnapshot(snapshot: AnswerSnapshot): string {
  const live = snapshot.liveCount > 0
    ? ` ${snapshot.liveCount} record${snapshot.liveCount === 1 ? ' was' : 's were'} read straight from your org.`
    : '';
  if (snapshot.phase === 'loading' || snapshot.phase === 'discovering') {
    const progress = snapshot.totalFamilies > 0 ? ` (${snapshot.doneFamilies} of ${snapshot.totalFamilies} types of metadata were in)` : '';
    return `Answered while the inventory was still loading${progress}.${live}`;
  }
  const time = snapshot.generatedAt ? safeDateText(snapshot.generatedAt, 'an unknown time') : 'an unknown time';
  return `Snapshot generated ${time}.${live}`;
}

export function AskPanel({ context, inventory, state: givenState, onNavigate, onFocusObject }: AskPanelProps) {
  const queryClient = useQueryClient();
  const [settings, updateSettings] = useAskSettings();
  const session = useSessionUsage();
  const [question, setQuestion] = useState('');
  const [running, setRunning] = useState(false);
  const [live, setLive] = useState<LiveEntry[]>([]);
  const [phase, setPhase] = useState('Reading your question…');
  const [result, setResult] = useState<AskResult | null>(null);
  const [error, setError] = useState<AskError | null>(null);
  const [history, setHistory] = useState<PriorTurn[]>([]);
  const [setupOpen, setSetupOpen] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  // A refresh to confirm: offered by the assistant (it arrives with the answer) or typed by the person.
  const actions = useInventoryActions();
  const [typedProposal, setTypedProposal] = useState<RefreshProposal | null>(null);
  const [dismissedProposal, setDismissedProposal] = useState<RefreshProposal | null>(null);
  const [refreshState, setRefreshState] = useState<RefreshCardState>('offered');
  const [refreshError, setRefreshError] = useState('');
  const [notice, setNotice] = useState('');
  // Skills that are on and approved. The picker lists them; a skill that is turned off stops being used at once.
  const { skills: skillEntries } = useSkills();
  const activeSkills = useMemo(() => skillEntries.filter((entry) => entry.active).map((entry) => entry.record), [skillEntries]);
  const [pickedSkill, setPickedSkill] = useState<string | null>(null);
  const chosenSkill = pickedSkill && activeSkills.some((skill) => skill.name === pickedSkill) ? pickedSkill : null;
  const controller = useRef<AbortController | null>(null);
  const snapshotState = useMemo(
    () => givenState ?? askInventoryState(inventory, { hasContext: Boolean(context) }),
    [givenState, inventory, context],
  );
  const suggestions = useMemo(() => suggestQuestions(inventory, snapshotState), [inventory, snapshotState]);
  const stateNote = describeAskState(snapshotState);
  // Leaving the page stops an answer in progress: it would otherwise keep calling a paid provider.
  useEffect(() => () => controller.current?.abort(), []);
  const blocks = useMemo(() => (result ? parseAnswerBlocks(result.report.segments) : []), [result]);

  const status = assistantStatus(settings);
  const proposal = typedProposal ?? (result?.proposal && result.proposal !== dismissedProposal ? result.proposal : null);
  // Refreshing needs the local app and a connected org: the same condition the tool is offered under.
  const canRefreshHere = context?.mode === 'live' && Boolean(actions?.refreshFamilies);
  const canAsk = snapshotState.phase !== 'no-org' && snapshotState.phase !== 'error' && snapshotState.phase !== 'not-enabled';

  const ask = async (text: string, forcedSkill?: string | null) => {
    const trimmed = text.trim().slice(0, MAX_QUESTION);
    if (!trimmed || running || !context || !canAsk) return;
    // "/skill-name question" uses that skill for this question; "/skill-name" alone selects it for the next ones.
    const slash = parseSkillCommand(trimmed, activeSkills.map((skill) => skill.name));
    if (slash && !slash.rest) {
      setPickedSkill(slash.name);
      setQuestion('');
      setNotice(`The skill "${slash.name}" is selected. Type your question.`);
      return;
    }
    const skillForThis = slash ? slash.name : forcedSkill !== undefined ? forcedSkill : chosenSkill;
    const asked = slash ? slash.rest : trimmed;
    // "refresh the DMOs" is an instruction to DCAT, not a question for the model: recognise it here, with
    // no model involved, and ask the person to confirm. It works before a model is connected.
    const command = parseRefreshCommand(asked);
    if (command) {
      setNotice('');
      if (!canRefreshHere) {
        setNotice(context.mode === 'demo'
          ? 'Demo mode uses fixed sample data, so there is nothing to refresh. Connect an org to load its metadata.'
          : 'Refreshing is available in the local app once an org is connected.');
        return;
      }
      setResult(null);
      setError(null);
      setRefreshState('offered');
      setRefreshError('');
      setDismissedProposal(null);
      setTypedProposal(planRefresh(command, 'You asked for this.'));
      setQuestion('');
      return;
    }
    if (assistantStatus(currentAskSettings()) === 'setup') {
      // Keep the question, connect a model right here, then ask it.
      setPending(trimmed);
      setSetupOpen(true);
      return;
    }
    const abort = new AbortController();
    controller.current = abort;
    setRunning(true);
    setError(null);
    setResult(null);
    setTypedProposal(null);
    setDismissedProposal(null);
    setRefreshState('offered');
    setNotice('');
    setLive([]);
    setPhase('Reading your question…');
    try {
      const answer = await askQuestion({
        question: asked,
        skillName: skillForThis ?? undefined,
        // Before the first batch there is no snapshot: an empty one stands in, and the tools read live.
        inventory: inventory ?? placeholderSnapshot(context),
        state: snapshotState,
        context,
        queryClient,
        settings: currentAskSettings(),
        prior: history,
        signal: abort.signal,
        onProgress: (event) => {
          if (event.type === 'asking') setPhase(event.label);
          else setLive((current) => applyProgress(current, event));
        },
      });
      setResult(answer);
      setHistory((current) => [...current, { question: asked, answer: answerPlainText(answer.report.segments) }].slice(-MAX_HISTORY));
    } catch (caught) {
      if (caught instanceof AskError && caught.code === 'aborted') setLive([]);
      else setError(caught instanceof AskError ? caught : new AskError('provider', 'Something went wrong while asking.'));
    } finally {
      controller.current = null;
      setRunning(false);
    }
  };

  const title = (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 id="ask-heading" className="flex items-center gap-2 text-lg font-semibold tracking-tight text-ink">
        <span className="grid size-7 place-items-center rounded-lg bg-brand-soft text-brand"><Icon name="sparkles" size={16} /></span>
        Ask about this org
      </h2>
      {status === 'ready' ? (
        <Badge tone="success" dot title="Your questions and the metadata used to answer them go to this model.">{settings.model}</Badge>
      ) : status === 'setup' ? (
        <Badge tone="neutral" title="Connect a model to start asking.">Not connected</Badge>
      ) : null}
    </div>
  );

  if (status === 'hosted') {
    return (
      <section aria-labelledby="ask-heading">
        {title}
        <p className="mt-2 rounded-lg bg-surface-alt px-3.5 py-3 text-sm text-ink-soft">
          Asking questions in plain English works when you run DCAT on your own computer, because the hosted site cannot call your AI provider.
          Run <span className="mono">npx -y @dcat-toolkit/dcat@latest</span> and open <span className="mono">http://127.0.0.1:3847</span>.
        </p>
      </section>
    );
  }

  if (status === 'paused') {
    return (
      <section aria-labelledby="ask-heading">
        {title}
        <div className="mt-2 flex flex-wrap items-center gap-3 rounded-lg bg-surface-alt px-3.5 py-3 text-sm text-ink-soft">
          <span>The assistant is paused. No questions are sent anywhere.</span>
          <Button variant="secondary" className="px-2.5 py-1 text-xs" onClick={() => updateSettings({ enabled: true })}>Resume</Button>
        </div>
      </section>
    );
  }

  if (snapshotState.phase === 'no-org') {
    return (
      <section aria-labelledby="ask-heading">
        {title}
        <div className="mt-2 flex flex-wrap items-center gap-3 rounded-lg bg-surface-alt px-3.5 py-3 text-sm text-ink-soft">
          <span>Connect an org, or switch to demo mode, to ask questions about its Data 360 metadata.</span>
          <Button variant="secondary" className="px-2.5 py-1 text-xs" onClick={() => onNavigate('orgs')}>Connect an org</Button>
        </div>
      </section>
    );
  }

  if (snapshotState.phase === 'not-enabled') {
    return (
      <section aria-labelledby="ask-heading">
        {title}
        <p className="mt-2 rounded-lg bg-surface-alt px-3.5 py-3 text-sm text-ink-soft">
          Data 360 is not enabled for this org or user, so there is no metadata to ask about. Ask an administrator to enable it, then refresh the inventory.
        </p>
      </section>
    );
  }

  // The inventory has moved on since this answer: say so, and offer the same question again.
  const movedOn = Boolean(result) && !running && result!.snapshot.phase !== 'complete'
    && (snapshotState.phase === 'complete' || snapshotState.doneFamilies > result!.snapshot.doneFamilies);

  return (
    <section aria-labelledby="ask-heading">
      {title}
      <p className="mt-1 text-sm text-ink-soft">
        Ask in plain English. Answers come from this org's metadata, with sources you can open. Nothing is guessed.
      </p>
      {stateNote ? (
        <p
          role="status"
          className={`mt-2 flex items-start gap-2 rounded-lg px-3 py-2 text-xs leading-5 ${stateNote.tone === 'warning' ? 'bg-warning-soft text-ink-soft' : 'bg-brand-soft/60 text-ink-soft'}`}
          data-testid="ask-state-note"
        >
          {snapshotState.phase === 'loading' || snapshotState.phase === 'discovering'
            ? <span aria-hidden="true" className="mt-1 block size-2.5 shrink-0 animate-pulse rounded-full bg-brand" />
            : <Icon name="info" size={14} className="mt-0.5 shrink-0" />}
          <span>{stateNote.text}</span>
        </p>
      ) : null}

      <form
        className="mt-4 space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          void ask(question);
        }}
      >
        <AskComposer
          question={question}
          maxLength={MAX_QUESTION}
          onChange={setQuestion}
          onSubmit={() => void ask(question)}
          onStop={() => controller.current?.abort()}
          running={running}
          settings={settings}
          update={updateSettings}
          ready={status === 'ready'}
          onConnect={() => setSetupOpen(true)}
          placeholder={askPlaceholder(snapshotState, suggestions)}
          disabled={!canAsk}
          skills={activeSkills.map((skill) => ({ name: skill.name, description: skill.description }))}
          skillName={chosenSkill}
          onSkillChange={setPickedSkill}
        />
        {suggestions.length > 0 && !running && !result && !setupOpen && canAsk ? (
          <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Example questions">
            <span className="text-xs text-ink-soft">Try:</span>
            {suggestions.map((suggestion) => (
              <button
                key={suggestion}
                type="button"
                className="btn-secondary px-2.5 py-1 text-xs"
                onClick={() => {
                  setQuestion(suggestion);
                  void ask(suggestion);
                }}
              >
                {suggestion}
              </button>
            ))}
          </div>
        ) : null}
      </form>

      {notice ? <p className="mt-2 rounded-lg bg-surface-alt px-3 py-2 text-xs text-ink-soft" role="status">{notice}</p> : null}

      {proposal ? (
        <RefreshProposalCard
          proposal={proposal}
          state={refreshState}
          error={refreshError}
          onConfirm={() => {
            setRefreshState('running');
            setRefreshError('');
            void actions?.refreshFamilies?.(proposal.families)
              .then(() => setRefreshState('done'))
              .catch((caught: unknown) => {
                setRefreshError(caught instanceof Error ? caught.message : '');
                setRefreshState('error');
              });
          }}
          onDismiss={() => {
            setDismissedProposal(proposal);
            setTypedProposal(null);
            setRefreshState('offered');
          }}
          onStop={() => actions?.cancelRefresh()}
        />
      ) : null}

      {setupOpen ? (
        <div className="mt-3">
          <AskSetup
            settings={settings}
            update={updateSettings}
            pendingQuestion={pending ?? undefined}
            onCancel={() => { setSetupOpen(false); setPending(null); }}
            onConnected={() => {
              setSetupOpen(false);
              const next = pending;
              setPending(null);
              if (next) void ask(next);
            }}
          />
        </div>
      ) : null}

      {running ? <ThinkingView phase={phase} entries={live} /> : null}

      {error ? (
        <div role="alert" className="mt-3 rounded-lg border border-danger/20 bg-danger-soft px-3.5 py-3 text-sm text-danger">
          <p className="font-medium">{error.message}</p>
          {error.hint ? <p className="mt-1 text-xs">{error.hint}</p> : null}
          {RECONNECT_ERRORS.has(error.code) ? (
            <div className="mt-2 flex flex-wrap gap-2">
              <Button variant="secondary" className="px-2.5 py-1 text-xs" onClick={() => { setError(null); setSetupOpen(true); }}>Reconnect</Button>
              <Button variant="quiet" className="px-2.5 py-1 text-xs" onClick={() => onNavigate('settings')}>Open Settings</Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {result ? (
        <section className="mt-4 space-y-3" aria-label="Answer" aria-live="polite">
          <div className="rounded-lg border border-line bg-surface-alt/50 p-4">
            <AnswerView blocks={blocks} onOpen={onFocusObject} />
          </div>

          {result.caveats.length > 0 ? (
            <ul className="space-y-1 rounded-lg border border-warning/25 bg-warning-soft px-3.5 py-2.5 text-xs text-ink-soft" aria-label="Limits of this answer">
              {result.caveats.map((caveat) => <li key={caveat}>{caveat}</li>)}
            </ul>
          ) : null}

          {movedOn ? (
            <div className="flex flex-wrap items-center gap-3 rounded-lg border border-brand/25 bg-brand-soft/50 px-3.5 py-2.5 text-xs text-ink-soft" data-testid="ask-moved-on">
              <span>More of the inventory has loaded since this answer, so asking again may find more.</span>
              <Button variant="secondary" className="px-2.5 py-1 text-xs" onClick={() => void ask(result.question, result.skillsUsed?.find((use) => use.chosen)?.name ?? null)}>Ask again</Button>
            </div>
          ) : null}

          <details className="rounded-lg border border-line px-3.5 py-2.5 text-xs text-ink-soft">
            <summary className="cursor-pointer font-medium text-ink">
              How this was found ({result.trace.length} lookup{result.trace.length === 1 ? '' : 's'})
            </summary>
            <ThinkingView entries={timelineToLive(result)} finished />
            <p className="mt-2">{describeAnswerSnapshot(result.snapshot)} Lookups ran in this browser; a record the inventory did not have yet was read from your org through DCAT's read-only connection. Only their short results were sent to {settings.model}.</p>
          </details>

          {result.skillsUsed && result.skillsUsed.length > 0 ? (
            <p className="text-xs text-ink-soft" data-testid="ask-skills-used">
              Guided by {result.skillsUsed.map((use) => `${use.name} (${use.source === 'builtin' ? 'built in' : 'yours'}${use.chosen ? ', you chose it' : ''})`).join(', ')}.
            </p>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-faint">
            <span>
              {describeUsage(result.usage)} · {result.calls} request{result.calls === 1 ? '' : 's'}
              {session.questions > 0 ? ` · this session ≈${formatTokens(totalTokens(session))} tokens` : ''}
              {settings.sessionTokenBudget > 0 ? ` of ${formatTokens(settings.sessionTokenBudget)}` : ''}
            </span>
            <CopyButton value={answerPlainText(result.report.segments)} label="Copy answer" icon="copy" />
          </div>
        </section>
      ) : null}
    </section>
  );
}

/** Fold one progress event into the live list: notes append, a lookup starts running, then finishes. */
export function applyProgress(entries: LiveEntry[], event: AskProgress): LiveEntry[] {
  if (event.type === 'thought') {
    const note: LiveEntry = { key: `t${entries.length}`, type: 'thought', text: event.label };
    return [...entries, note].slice(-14);
  }
  if (event.type === 'tool') {
    const step: LiveEntry = { key: event.id ?? `s${entries.length}`, type: 'step', text: event.label, status: 'running', startedAt: Date.now() };
    return [...entries, step].slice(-14);
  }
  if (event.type === 'tool-done') {
    return entries.map((entry): LiveEntry => (entry.type === 'step' && entry.key === event.id
      ? { ...entry, status: event.isError ? 'error' : 'done', summary: event.label, ...(event.live ? { live: true } : {}) }
      : entry));
  }
  return entries;
}

function timelineToLive(result: AskResult): LiveEntry[] {
  return result.timeline.map((entry, index): LiveEntry => (entry.type === 'thought'
    ? { key: `t${index}`, type: 'thought', text: entry.text }
    : { key: `${index}-${entry.id}`, type: 'step', text: entry.text, status: entry.isError ? 'error' : 'done', summary: entry.summary, ...(entry.live ? { live: true } : {}) }));
}
