import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { trapDialogFocus } from '../../lib/focusTrap.ts';
import type { PreparedSkill } from '../../lib/ask/skills/importSkill.ts';
import type { FindingSeverity, IgnoredFile, SkillFinding, SkillRecord } from '../../lib/ask/skills/types.ts';
import { Badge, Button } from '../ui/index.ts';

const SEVERITY: Record<FindingSeverity, { label: string; tone: 'danger' | 'warning' | 'neutral' }> = {
  high: { label: 'Read carefully', tone: 'danger' },
  medium: { label: 'Worth a look', tone: 'warning' },
  info: { label: 'For information', tone: 'neutral' },
};

export interface SkillReviewProps {
  record: SkillRecord;
  /** The text of SKILL.md as it will be saved. */
  text: string;
  findings: SkillFinding[];
  highest: FindingSeverity | null;
  warnings: string[];
  ignored: IgnoredFile[];
  /** A skill with this name is already saved and would be replaced. */
  replaces: boolean;
  /** Reviewing a skill already saved: the choices are to approve it, or to close. */
  existing?: { approved: boolean; enabled: boolean };
  error?: string;
  busy?: boolean;
  onAdd: (options: { enable: boolean }) => void;
  onClose: () => void;
}

export function reviewFromPrepared(prepared: PreparedSkill): Pick<SkillReviewProps, 'record' | 'text' | 'findings' | 'highest' | 'warnings' | 'ignored'> | null {
  if (!prepared.ok || !prepared.record) return null;
  return { record: prepared.record, text: prepared.text, findings: prepared.findings, highest: prepared.highest, warnings: prepared.warnings, ignored: prepared.ignored };
}

/**
 * Everything about a skill, shown before it can be used: the full text as plain text, anything the checks
 * noticed, and what turning it on means. Skills are instructions, never code, and cannot give the assistant
 * new abilities. They can still mislead, so the person reads, and a skill with a serious finding needs an
 * explicit "I have read this and trust it".
 */
export function SkillReviewDialog({ record, text, findings, highest, warnings, ignored, replaces, existing, error, busy = false, onAdd, onClose }: SkillReviewProps) {
  const titleId = useId();
  const descriptionId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const [trusted, setTrusted] = useState(false);
  const needsTrust = highest === 'high';
  const reasons = findings.filter((finding) => finding.severity !== 'info');
  const notes = findings.filter((finding) => finding.severity === 'info' && finding.rule !== 'ignored-file');

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeRef.current();
      trapDialogFocus(event, dialogRef.current);
    };
    document.addEventListener('keydown', onKeyDown);
    dialogRef.current?.querySelector<HTMLElement>('[data-dialog-cancel]')?.focus();
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      previous?.focus();
    };
  }, []);

  const blocked = needsTrust && !trusted;
  const reviewing = Boolean(existing);

  return createPortal(
    <div className="fixed inset-0 z-50 grid place-items-center px-4 py-6">
      <button type="button" aria-label="Dismiss dialog" onClick={onClose} className="absolute inset-0 cursor-default bg-ink/40" />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        tabIndex={-1}
        className="relative flex max-h-[calc(100dvh-3rem)] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-line bg-surface shadow-popover"
        data-testid="skill-review"
      >
        <div className="overflow-y-auto px-5 py-4">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id={titleId} className="text-lg font-semibold text-ink">{reviewing ? 'Review skill' : 'Add this skill?'}: {record.name}</h2>
            {record.source === 'builtin' ? <Badge tone="brand">Built in</Badge> : <Badge>Added by you</Badge>}
          </div>
          <p id={descriptionId} className="mt-1 text-sm text-ink-soft">{record.description}</p>

          <div className="mt-3 rounded-lg border border-line bg-surface-alt px-3.5 py-3 text-xs text-ink-soft">
            <p className="font-medium text-ink">What a skill can and cannot do</p>
            <ul className="mt-1 list-disc space-y-1 pl-5">
              <li>It is written guidance. DCAT never runs anything from it, and it cannot give the assistant new tools, access or permissions.</li>
              <li>It can still change how the assistant approaches a question and how it words the answer, so read it as you would a set of instructions for a colleague.</li>
              <li>When the assistant uses it, its text is sent to your AI provider along with your question.</li>
              <li>Answers that use it say so. Citations are still checked against what was actually looked up, whatever the skill says.</li>
            </ul>
          </div>

          {warnings.length > 0 ? (
            <ul className="mt-3 space-y-1 rounded-lg border border-warning/25 bg-warning-soft px-3.5 py-2.5 text-xs text-ink-soft" aria-label="Things to know">
              {warnings.map((warning) => <li key={warning}>{warning}</li>)}
            </ul>
          ) : null}

          <section className="mt-3" aria-label="What the checks noticed">
            <h3 className="text-sm font-semibold text-ink">What the checks noticed</h3>
            {reasons.length === 0 ? (
              <p className="mt-1 text-xs text-ink-soft">Nothing unusual. This is a quick automatic check, not a guarantee: read the text below.</p>
            ) : (
              <ul className="mt-1.5 space-y-1.5">
                {reasons.map((finding, index) => (
                  <li key={`${finding.rule}-${finding.source}-${finding.line}-${index}`} className="rounded-lg border border-line px-3 py-2 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone={SEVERITY[finding.severity].tone}>{SEVERITY[finding.severity].label}</Badge>
                      <span className="text-ink">{finding.message}</span>
                    </div>
                    <p className="mt-1 text-ink-faint">{finding.source}{finding.line > 0 ? `, line ${finding.line}` : ''}{finding.excerpt ? ': ' : ''}{finding.excerpt ? <span className="mono">{finding.excerpt}</span> : null}</p>
                  </li>
                ))}
              </ul>
            )}
            {notes.length > 0 ? <ul className="mt-1.5 list-disc space-y-0.5 pl-5 text-xs text-ink-soft">{notes.map((note) => <li key={note.message}>{note.message}</li>)}</ul> : null}
          </section>

          {ignored.length > 0 ? (
            <section className="mt-3" aria-label="Files left out">
              <h3 className="text-sm font-semibold text-ink">Files left out</h3>
              <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs text-ink-soft">
                {ignored.map((file) => <li key={file.path}><span className="mono">{file.path}</span>: {file.reason}</li>)}
              </ul>
            </section>
          ) : null}

          <section className="mt-3" aria-label="The skill's text">
            <h3 className="text-sm font-semibold text-ink">The skill's text</h3>
            <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap rounded-lg border border-line bg-surface-alt p-3 text-xs text-ink" tabIndex={0}>{text || record.body}</pre>
            {record.files.map((file) => (
              <details key={file.path} className="mt-1.5 rounded-lg border border-line px-3 py-2">
                <summary className="cursor-pointer text-xs font-medium text-ink"><span className="mono">{file.path}</span> (read only if the assistant asks for it)</summary>
                <pre className="mt-1.5 max-h-48 overflow-auto whitespace-pre-wrap text-xs text-ink-soft" tabIndex={0}>{file.text}</pre>
              </details>
            ))}
          </section>

          {replaces && !reviewing ? <p className="mt-3 text-xs text-warning" role="status">A skill called "{record.name}" is already saved. Adding this replaces it, and the new text needs your approval before it is used.</p> : null}
          {needsTrust ? (
            <label className="mt-3 flex items-start gap-2 rounded-lg border border-danger/25 bg-danger-soft px-3.5 py-2.5 text-xs text-ink">
              <input type="checkbox" className="mt-0.5" checked={trusted} onChange={(event) => setTrusted(event.target.checked)} />
              <span>I have read this skill, including the points marked "Read carefully", and I trust it.</span>
            </label>
          ) : null}
          {error ? <p className="mt-3 text-xs text-danger" role="alert">{error}</p> : null}
        </div>

        <div className="flex flex-wrap justify-end gap-2 border-t border-line bg-surface px-5 py-3">
          <Button variant="quiet" onClick={onClose} data-dialog-cancel>{reviewing && existing?.approved ? 'Close' : 'Cancel'}</Button>
          {reviewing && existing?.approved ? null : (
            <>
              <Button variant="secondary" disabled={blocked || busy} onClick={() => onAdd({ enable: false })}>{reviewing ? 'Approve, keep off' : 'Add, keep off'}</Button>
              <Button variant="primary" disabled={blocked || busy} onClick={() => onAdd({ enable: true })}>{reviewing ? 'Approve and turn on' : 'Add and turn on'}</Button>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
