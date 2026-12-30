import { useMemo } from 'react';
import { answerPlainText, parseAnswerBlocks } from '../../lib/ask/answerBlocks.ts';
import type { AnswerSnapshot, AskResult } from '../../lib/ask/orchestrator.ts';
import { answerFileName, answerToMarkdown } from '../../lib/ask/share.ts';
import { downloadText } from '../../lib/ask/skills/download.ts';
import { describeUsage } from '../../lib/ask/usage.ts';
import { safeDateText } from '../../lib/inventory.ts';
import type { FocusObject } from '../../lib/objectDetail.ts';
import { Icon } from '../Icon.tsx';
import { Button, CopyButton } from '../ui/index.ts';
import { AnswerView } from './AnswerView.tsx';
import type { ResolveLive } from './AnswerView.tsx';
import { ThinkingView } from './ThinkingView.tsx';
import type { LiveEntry } from './ThinkingView.tsx';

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

function timelineToLive(result: AskResult): LiveEntry[] {
  return result.timeline.map((entry, index): LiveEntry => (entry.type === 'thought'
    ? { key: `t${index}`, type: 'thought', text: entry.text }
    : { key: `${index}-${entry.id}`, type: 'step', text: entry.text, status: entry.isError ? 'error' : 'done', summary: entry.summary, ...(entry.live ? { live: true } : {}) }));
}

interface AnswerCardProps {
  result: AskResult;
  /** The model that wrote it, for the footer and the shared note. */
  model: string;
  /** Names the region for people using a screen reader: "Answer" for the newest, "Earlier answer" for the rest. */
  label: string;
  onOpen?: (focus: FocusObject) => void;
  resolveLive?: ResolveLive;
  /** More of the inventory has loaded since this answer was written. */
  movedOn?: boolean;
  onAskAgain?: () => void;
  /** Next questions worked out in code from what this answer looked at. */
  followUps?: string[];
  onFollowUp?: (question: string) => void;
  /** What this session has used so far, appended to the usage line. Only the newest answer shows it. */
  sessionNote?: string;
}

/** One answer: the text with its sources, the limits that came with it, how it was found, and ways to keep or share it. */
export function AnswerCard({ result, model, label, onOpen, resolveLive, movedOn = false, onAskAgain, followUps = [], onFollowUp, sessionNote = '' }: AnswerCardProps) {
  const blocks = useMemo(() => parseAnswerBlocks(result.report.segments), [result]);
  const markdown = useMemo(() => answerToMarkdown(result, { model }), [result, model]);
  // Loading a skill reads nothing from the org, so it is not counted as a lookup.
  const lookupCount = result.trace.filter((entry) => entry.name !== 'use_skill').length;

  return (
    <section className="mt-4 space-y-3" aria-label={label} aria-live="polite">
      <div className="rounded-lg border border-line bg-surface-alt/50 p-4">
        <AnswerView blocks={blocks} onOpen={onOpen} resolveLive={resolveLive} />
      </div>

      {result.caveats.length > 0 ? (
        <ul className="space-y-1 rounded-lg border border-warning/25 bg-warning-soft px-3.5 py-2.5 text-xs text-ink-soft" aria-label="Limits of this answer">
          {result.caveats.map((caveat) => <li key={caveat}>{caveat}</li>)}
        </ul>
      ) : null}

      {movedOn && onAskAgain ? (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-brand/25 bg-brand-soft/50 px-3.5 py-2.5 text-xs text-ink-soft" data-testid="ask-moved-on">
          <span>More of the inventory has loaded since this answer, so asking again may find more.</span>
          <Button variant="secondary" className="px-2.5 py-1 text-xs" onClick={onAskAgain}>Ask again</Button>
        </div>
      ) : null}

      {followUps.length > 0 && onFollowUp ? (
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Next questions">
          <span className="text-xs text-ink-soft">Next:</span>
          {followUps.map((question) => (
            <button key={question} type="button" className="btn-secondary px-2.5 py-1 text-xs" onClick={() => onFollowUp(question)}>{question}</button>
          ))}
        </div>
      ) : null}

      <details className="rounded-lg border border-line px-3.5 py-2.5 text-xs text-ink-soft">
        <summary className="cursor-pointer font-medium text-ink">
          How this was found ({lookupCount} lookup{lookupCount === 1 ? '' : 's'})
        </summary>
        <ThinkingView entries={timelineToLive(result)} finished />
        <p className="mt-2">{describeAnswerSnapshot(result.snapshot)} Lookups ran in this browser; a record the inventory did not have yet was read from your org through DCAT's read-only connection. Only their short results were sent to {model}.</p>
      </details>

      {result.skillsUsed && result.skillsUsed.length > 0 ? (
        <p className="text-xs text-ink-soft" data-testid="ask-skills-used">
          Guided by {result.skillsUsed.map((use) => `${use.name} (${use.source === 'builtin' ? 'built in' : 'yours'}${use.chosen ? ', you chose it' : ''})`).join(', ')}.
        </p>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-faint">
        <span>
          {describeUsage(result.usage)} · {result.calls} request{result.calls === 1 ? '' : 's'}
          {sessionNote}
        </span>
        <span className="flex flex-wrap items-center gap-1">
          <CopyButton value={answerPlainText(result.report.segments)} label="Copy answer" icon="copy" />
          <CopyButton value={markdown} label="Copy as Markdown" icon="copy" />
          <Button variant="quiet" className="px-2 py-1 text-xs" icon={<Icon name="download" size={14} />} onClick={() => downloadText(answerFileName(result.question), markdown)}>
            Download .md
          </Button>
        </span>
      </div>
    </section>
  );
}
