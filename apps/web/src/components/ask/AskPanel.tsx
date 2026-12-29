import { useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { InventorySnapshot } from '@dcat/core';
import { answerPlainText, parseAnswerBlocks } from '../../lib/ask/answerBlocks.ts';
import { askQuestion, unavailableReason } from '../../lib/ask/engine.ts';
import { keyStore } from '../../lib/ask/keyStore.ts';
import type { AskProgress, AskResult } from '../../lib/ask/orchestrator.ts';
import type { PriorTurn } from '../../lib/ask/prompt.ts';
import { keyMatchesProvider, validateBaseUrl } from '../../lib/ask/settings.ts';
import { AskError } from '../../lib/ask/types.ts';
import { useAskSettings } from '../../lib/ask/useAskSettings.ts';
import { describeUsage, formatTokens, totalTokens, useSessionUsage } from '../../lib/ask/usage.ts';
import type { FocusObject } from '../../lib/objectDetail.ts';
import type { WorkspaceContext } from '../../lib/workspace.ts';
import type { Page } from '../../navigation.ts';
import { Badge, Button, CopyButton, Panel, SectionHeading } from '../ui/index.ts';
import { AnswerView } from './AnswerView.tsx';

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

function needsKey(provider: string, baseUrl: string): boolean {
  if (provider === 'anthropic') return true;
  const checked = validateBaseUrl(baseUrl);
  if (!checked.ok) return true;
  try {
    return !['localhost', '127.0.0.1', '[::1]'].includes(new URL(checked.url).hostname);
  } catch {
    return true;
  }
}

const SETTINGS_ERRORS = new Set(['no-key', 'auth', 'model', 'not-enabled', 'provider']);

export function AskPanel({ context, inventory, onNavigate, onFocusObject }: AskPanelProps) {
  const queryClient = useQueryClient();
  const [settings] = useAskSettings();
  const session = useSessionUsage();
  const [question, setQuestion] = useState('');
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<AskProgress[]>([]);
  const [result, setResult] = useState<AskResult | null>(null);
  const [error, setError] = useState<AskError | null>(null);
  const [history, setHistory] = useState<PriorTurn[]>([]);
  const controller = useRef<AbortController | null>(null);
  const suggestions = useMemo(() => suggestQuestions(inventory), [inventory]);
  const blocks = useMemo(() => (result ? parseAnswerBlocks(result.report.segments) : []), [result]);

  const unavailable = unavailableReason(settings);
  const keyMissing = !unavailable && needsKey(settings.provider, settings.baseUrl)
    && (!keyStore.has() || !keyMatchesProvider(settings));

  const ask = async (text: string) => {
    const trimmed = text.trim().slice(0, MAX_QUESTION);
    if (!trimmed || running) return;
    const abort = new AbortController();
    controller.current = abort;
    setRunning(true);
    setError(null);
    setResult(null);
    setProgress([]);
    try {
      const answer = await askQuestion({
        question: trimmed,
        inventory,
        context,
        queryClient,
        settings,
        prior: history,
        signal: abort.signal,
        onProgress: (event) => setProgress((current) => [...current.slice(-5), event]),
      });
      setResult(answer);
      setHistory((current) => [...current, { question: trimmed, answer: answerPlainText(answer.report.segments) }].slice(-MAX_HISTORY));
    } catch (caught) {
      if (caught instanceof AskError && caught.code === 'aborted') setProgress([]);
      else setError(caught instanceof AskError ? caught : new AskError('provider', 'Something went wrong while asking.'));
    } finally {
      controller.current = null;
      setRunning(false);
    }
  };

  if (unavailable?.code === 'hosted') {
    return (
      <Panel aria-labelledby="ask-heading">
        <SectionHeading id="ask-heading" title="Ask about this org" description="Plain-English questions, answered from this org's metadata." />
        <p className="mt-3 rounded-lg bg-surface-alt px-3.5 py-3 text-sm text-ink-soft">{unavailable.message} {unavailable.hint}</p>
      </Panel>
    );
  }

  if (unavailable) {
    return (
      <Panel aria-labelledby="ask-heading">
        <SectionHeading
          id="ask-heading"
          title="Ask about this org"
          description="Connect your own AI model and ask questions in plain English. DCAT looks things up in this org's metadata and shows its sources."
          action={<Button variant="secondary" onClick={() => onNavigate('settings')}>Set up the assistant</Button>}
        />
        <p className="mt-3 text-xs text-ink-soft">Off by default. Questions and the metadata needed to answer them are sent to the provider you choose, never to DCAT.</p>
      </Panel>
    );
  }

  return (
    <Panel aria-labelledby="ask-heading">
      <SectionHeading
        id="ask-heading"
        title="Ask about this org"
        description="Answers come from this org's metadata, with sources you can open. Nothing is guessed."
        action={<Badge tone="neutral" title="Your questions and the metadata used to answer them go to this model.">{settings.model}</Badge>}
      />

      <form
        className="mt-4 space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          void ask(question);
        }}
      >
        <label htmlFor="ask-question" className="label-xs block">Your question</label>
        <textarea
          id="ask-question"
          className="input min-h-[4.5rem] w-full resize-y py-2 text-sm"
          rows={2}
          maxLength={MAX_QUESTION}
          value={question}
          placeholder="For example: How is Enrich Order Items built, and which orders does it keep?"
          onChange={(event) => setQuestion(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              void ask(question);
            }
          }}
        />
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" variant="primary" disabled={running || keyMissing || question.trim().length === 0}>
            {running ? 'Asking…' : 'Ask'}
          </Button>
          {running ? <Button variant="secondary" onClick={() => controller.current?.abort()}>Stop</Button> : null}
          {keyMissing ? (
            <span className="text-xs text-ink-soft">
              Add your API key in{' '}
              <button type="button" className="font-semibold text-brand underline underline-offset-2" onClick={() => onNavigate('settings')}>Settings</button>{' '}
              to ask.
            </span>
          ) : (
            <span className="text-xs text-ink-faint">Ctrl or ⌘ + Enter to ask</span>
          )}
        </div>
        {suggestions.length > 0 && !running && !result ? (
          <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Example questions">
            <span className="text-xs text-ink-soft">Try:</span>
            {suggestions.map((suggestion) => (
              <button
                key={suggestion}
                type="button"
                className="btn-secondary px-2.5 py-1 text-xs"
                disabled={keyMissing}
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

      <div aria-live="polite" className="mt-3">
        {running ? (
          <ul className="space-y-1 text-xs text-ink-soft" aria-label="What the assistant is doing">
            {progress.map((event, index) => (
              <li key={`${index}-${event.label}`} className={index === progress.length - 1 ? 'font-medium text-ink' : ''}>
                {event.type === 'tool-done' ? '✓ ' : ''}{event.label}
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      {error ? (
        <div role="alert" className="mt-3 rounded-lg border border-danger/20 bg-danger-soft px-3.5 py-3 text-sm text-danger">
          <p className="font-medium">{error.message}</p>
          {error.hint ? <p className="mt-1 text-xs">{error.hint}</p> : null}
          {SETTINGS_ERRORS.has(error.code) ? (
            <Button variant="secondary" className="mt-2 px-2.5 py-1 text-xs" onClick={() => onNavigate('settings')}>Open Settings</Button>
          ) : null}
        </div>
      ) : null}

      {result ? (
        <section className="mt-4 space-y-3" aria-label="Answer">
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
            <ul className="mt-2 space-y-1" aria-label="Lookups">
              {result.trace.length === 0 ? <li>No lookups were made.</li> : null}
              {result.trace.map((entry) => (
                <li key={entry.id}>
                  <span aria-hidden="true">{entry.isError ? '✗' : '✓'} </span>
                  {entry.summary}
                </li>
              ))}
            </ul>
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
    </Panel>
  );
}
