import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { InventorySnapshot } from '@dcat/core';
import { answerPlainText, parseAnswerBlocks } from '../../lib/ask/answerBlocks.ts';
import { askQuestion } from '../../lib/ask/engine.ts';
import type { AskProgress, AskResult } from '../../lib/ask/orchestrator.ts';
import { ThinkingView } from './ThinkingView.tsx';
import type { LiveEntry } from './ThinkingView.tsx';
import type { PriorTurn } from '../../lib/ask/prompt.ts';
import { assistantStatus } from '../../lib/ask/readiness.ts';
import { currentAskSettings } from '../../lib/ask/settings.ts';
import { AskError } from '../../lib/ask/types.ts';
import { useAskSettings } from '../../lib/ask/useAskSettings.ts';
import { describeUsage, formatTokens, totalTokens, useSessionUsage } from '../../lib/ask/usage.ts';
import type { FocusObject } from '../../lib/objectDetail.ts';
import type { WorkspaceContext } from '../../lib/workspace.ts';
import type { Page } from '../../navigation.ts';
import { Icon } from '../Icon.tsx';
import { Badge, Button, CopyButton } from '../ui/index.ts';
import { AnswerView } from './AnswerView.tsx';
import { AskComposer } from './AskComposer.tsx';
import { AskSetup } from './AskSetup.tsx';

interface AskPanelProps {
  context: WorkspaceContext;
  inventory: InventorySnapshot;
  onNavigate: (page: Page) => void;
  onFocusObject?: (target: FocusObject) => void;
}

const MAX_QUESTION = 1_000;
const MAX_HISTORY = 3;

/** Starter questions built from what this snapshot actually contains. */
export function suggestQuestions(inventory: InventorySnapshot): string[] {
  const suggestions: string[] = [];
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
  return suggestions.slice(0, 4);
}

/** Failures the user fixes by reconnecting the model. */
const RECONNECT_ERRORS = new Set(['no-key', 'auth', 'model', 'provider']);

export function AskPanel({ context, inventory, onNavigate, onFocusObject }: AskPanelProps) {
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
  const controller = useRef<AbortController | null>(null);
  const suggestions = useMemo(() => suggestQuestions(inventory), [inventory]);
  // Leaving the page stops an answer in progress: it would otherwise keep calling a paid provider.
  useEffect(() => () => controller.current?.abort(), []);
  const blocks = useMemo(() => (result ? parseAnswerBlocks(result.report.segments) : []), [result]);

  const status = assistantStatus(settings);

  const ask = async (text: string) => {
    const trimmed = text.trim().slice(0, MAX_QUESTION);
    if (!trimmed || running) return;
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
    setLive([]);
    setPhase('Reading your question…');
    try {
      const answer = await askQuestion({
        question: trimmed,
        inventory,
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
      setHistory((current) => [...current, { question: trimmed, answer: answerPlainText(answer.report.segments) }].slice(-MAX_HISTORY));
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

  return (
    <section aria-labelledby="ask-heading">
      {title}
      <p className="mt-1 text-sm text-ink-soft">
        Ask in plain English. Answers come from this org's metadata, with sources you can open. Nothing is guessed.
      </p>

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
        />
        {suggestions.length > 0 && !running && !result && !setupOpen ? (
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

          <details className="rounded-lg border border-line px-3.5 py-2.5 text-xs text-ink-soft">
            <summary className="cursor-pointer font-medium text-ink">
              How this was found ({result.trace.length} lookup{result.trace.length === 1 ? '' : 's'})
            </summary>
            <ThinkingView entries={timelineToLive(result)} finished />
            <p className="mt-2">Snapshot generated {new Date(inventory.generatedAt).toLocaleString()}. Lookups ran in this browser (a transform's detail may have been loaded from your org first); only their short results were sent to {settings.model}.</p>
          </details>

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
    const step: LiveEntry = { key: event.id ?? `s${entries.length}`, type: 'step', text: event.label, status: 'running' };
    return [...entries, step].slice(-14);
  }
  if (event.type === 'tool-done') {
    return entries.map((entry): LiveEntry => (entry.type === 'step' && entry.key === event.id
      ? { ...entry, status: event.isError ? 'error' : 'done', summary: event.label }
      : entry));
  }
  return entries;
}

function timelineToLive(result: AskResult): LiveEntry[] {
  return result.timeline.map((entry, index): LiveEntry => (entry.type === 'thought'
    ? { key: `t${index}`, type: 'thought', text: entry.text }
    : { key: `${index}-${entry.id}`, type: 'step', text: entry.text, status: entry.isError ? 'error' : 'done', summary: entry.summary }));
}
