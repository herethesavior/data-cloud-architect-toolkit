import { useEffect, useState } from 'react';
import { Icon } from '../Icon.tsx';
import { Badge } from '../ui/index.ts';

export type LiveEntry =
  | { key: string; type: 'thought'; text: string }
  | {
    key: string;
    type: 'step';
    text: string;
    status: 'running' | 'done' | 'error';
    summary?: string;
    /** When the lookup started, to show how long a slow one has been going. */
    startedAt?: number;
    /** The result was read from the org itself, not from the snapshot. */
    live?: boolean;
  };

/** A lookup that has taken this long is worth explaining. Reading from the org starts a process and takes seconds. */
const SLOW_STEP_SECONDS = 4;

interface ThinkingViewProps {
  entries: LiveEntry[];
  /** What the assistant is doing right now, for the header. Omitted once the answer is done. */
  phase?: string;
  /** Show the saved timeline of a finished answer instead of the live one. */
  finished?: boolean;
}

function Marker({ entry }: { entry: LiveEntry }) {
  if (entry.type === 'thought') return <Icon name="sparkles" size={13} className="mt-0.5 text-brand" />;
  if (entry.status === 'running') return <span aria-hidden="true" className="mt-1 block size-3 animate-spin rounded-full border-2 border-brand border-t-transparent" />;
  if (entry.status === 'error') return <span aria-hidden="true" className="mt-px text-sm leading-none text-danger">✗</span>;
  return <Icon name="check" size={13} className="mt-0.5 text-success" />;
}

/**
 * What the assistant is doing, as it happens: its own notes ("I'll check how this transform
 * filters") and each lookup, running then done with what it found. Shown live while an answer is
 * being worked out, and kept with the answer afterwards so it can be checked.
 */
export function ThinkingView({ entries, phase, finished = false }: ThinkingViewProps) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (finished) return;
    const timer = window.setInterval(() => setSeconds((value) => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [finished]);

  const waited = (entry: LiveEntry): number =>
    entry.type === 'step' && entry.status === 'running' && entry.startedAt !== undefined
      ? Math.floor((Date.now() - entry.startedAt) / 1000)
      : 0;
  const slowest = entries.reduce((most, entry) => Math.max(most, waited(entry)), 0);

  if (finished && entries.length === 0) return <p className="mt-2">No lookups were made.</p>;

  return (
    <div
      className={finished ? 'mt-2' : 'mt-3 rounded-xl border border-line bg-surface-alt/60 px-3.5 py-3'}
      role={finished ? undefined : 'status'}
      aria-label={finished ? undefined : 'What the assistant is doing'}
    >
      {finished ? null : (
        <p className="flex items-center gap-2 text-sm font-medium text-ink">
          <span aria-hidden="true" className="size-2 animate-pulse rounded-full bg-brand" />
          {phase ?? 'Thinking…'}
          <span className="ml-auto text-xs font-normal tabular-nums text-ink-faint">{seconds}s</span>
        </p>
      )}
      {!finished && slowest >= SLOW_STEP_SECONDS ? (
        <p className="mt-1.5 text-xs text-ink-soft">Reading straight from your org can take up to half a minute. You can keep this page open or stop at any time.</p>
      ) : null}
      {entries.length > 0 ? (
        <ol className={`${finished ? '' : 'mt-2.5'} space-y-1.5`} aria-label={finished ? 'Lookups' : undefined}>
          {entries.map((entry) => (
            <li key={entry.key} className="flex items-start gap-2 text-xs leading-5">
              <Marker entry={entry} />
              {entry.type === 'thought' ? (
                <span className="italic text-ink-soft">{entry.text}</span>
              ) : (
                <span className={entry.status === 'running' ? 'text-ink' : 'text-ink-soft'}>
                  {entry.status === 'running' || !entry.summary ? entry.text : entry.summary}
                  {waited(entry) >= SLOW_STEP_SECONDS ? <span className="tabular-nums text-ink-faint"> · {waited(entry)}s</span> : null}
                  {entry.status !== 'running' && entry.live ? <Badge tone="brand" className="ml-1.5 align-middle">from your org</Badge> : null}
                </span>
              )}
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  );
}
