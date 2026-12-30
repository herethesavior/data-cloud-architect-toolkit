import { useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import { reviewRecord, skillToMarkdown, SKILL_TEMPLATE } from '../../lib/ask/skills/command.ts';
import { downloadText } from '../../lib/ask/skills/download.ts';
import { prepareSkill } from '../../lib/ask/skills/importSkill.ts';
import { skillStore } from '../../lib/ask/skills/store.ts';
import { SKILL_LIMITS } from '../../lib/ask/skills/types.ts';
import type { SkillEntry, SkillFile } from '../../lib/ask/skills/types.ts';
import { useSkills } from '../../lib/ask/skills/useSkills.ts';
import { Badge, Button, ConfirmDialog } from '../ui/index.ts';
import { SkillReviewDialog } from './SkillReviewDialog.tsx';
import type { SkillReviewProps } from './SkillReviewDialog.tsx';

/** A folder with more files than this is not a skill. Refused before anything is read. */
const MAX_CHOSEN_FILES = 200;
/** One file larger than this is refused before it is read into memory. */
const MAX_FILE_BYTES = 800_000;
const TEXT_NAME = /\.(?:md|txt)$/i;

type ReviewState = Omit<SkillReviewProps, 'onAdd' | 'onClose' | 'error' | 'busy'>;

/** Read what the person chose. Only text files are read, and only up to a size no skill needs. */
async function readChosen(list: FileList | null): Promise<{ files: SkillFile[] } | { problem: string }> {
  const chosen = list ? Array.from(list) : [];
  if (chosen.length === 0) return { problem: 'Nothing was chosen.' };
  if (chosen.length > MAX_CHOSEN_FILES) return { problem: 'That folder has far more files than a skill needs. Choose the skill folder itself.' };
  if (chosen.length === 1 && /\.(?:zip|gz|tgz|skill)$/i.test(chosen[0]!.name)) return { problem: 'Unzip the skill first, then choose its folder or its SKILL.md file. DCAT does not open archives.' };
  const files: SkillFile[] = [];
  for (const file of chosen) {
    const path = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
    if (!TEXT_NAME.test(path)) {
      // Listed in the review as left out; never read.
      files.push({ path, text: '' });
    } else if (file.size > MAX_FILE_BYTES) {
      return { problem: `${file.name} is larger than a skill needs (over ${Math.round(MAX_FILE_BYTES / 1000)} KB).` };
    } else {
      files.push({ path, text: await file.text() });
    }
  }
  // One file on its own is the skill, whatever it is called.
  if (files.length === 1 && TEXT_NAME.test(files[0]!.path)) files[0] = { path: 'SKILL.md', text: files[0]!.text };
  return { files };
}

function sizeLabel(entry: SkillEntry): string {
  const characters = entry.record.body.length + entry.record.files.reduce((sum, file) => sum + file.text.length, 0);
  return `about ${Math.max(1, Math.round(characters / 4)).toLocaleString()} tokens when used`;
}

export function SkillsSettings() {
  const { skills, saveFailed } = useSkills();
  const [pasted, setPasted] = useState('');
  const [problem, setProblem] = useState('');
  const [message, setMessage] = useState('');
  const [review, setReview] = useState<ReviewState | null>(null);
  const [reviewError, setReviewError] = useState('');
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);

  const activeCount = skills.filter((entry) => entry.active).length;
  const importedCount = skills.filter((entry) => entry.record.source === 'imported').length;

  const startReview = async (files: SkillFile[]) => {
    setProblem('');
    setMessage('');
    const prepared = await prepareSkill(files);
    if (!prepared.ok || !prepared.record) {
      setProblem(prepared.errors.join(' '));
      return;
    }
    const replaces = skills.some((entry) => entry.record.name === prepared.record!.name);
    setReviewError('');
    setReview({ record: prepared.record, text: prepared.text, findings: prepared.findings, highest: prepared.highest, warnings: prepared.warnings, ignored: prepared.ignored, replaces });
  };

  const onChosen = async (event: ChangeEvent<HTMLInputElement>) => {
    const result = await readChosen(event.target.files);
    // Allow choosing the same thing again after a problem.
    event.target.value = '';
    if ('problem' in result) setProblem(result.problem);
    else await startReview(result.files);
  };

  const confirm = async ({ enable }: { enable: boolean }) => {
    if (!review) return;
    setBusy(true);
    setReviewError('');
    // Reviewing a skill already saved approves what is saved; adding a new one saves it, approved.
    const result = review.existing
      ? await skillStore.approve(review.record.name, review.record.sha256)
      : await skillStore.add(review.record, { enable, approve: true });
    let outcome = result;
    if (result.ok && review.existing && enable) outcome = await skillStore.setEnabled(review.record.name, true);
    setBusy(false);
    if (!outcome.ok) {
      setReviewError(outcome.reason);
      return;
    }
    setMessage(enable ? `"${review.record.name}" is on. The assistant can use it from the next question.` : `"${review.record.name}" is saved and off. Turn it on when you want it used.`);
    if (!review.existing) setPasted('');
    setReview(null);
  };

  const openExisting = (entry: SkillEntry) => {
    const { findings, highest } = reviewRecord(entry.record);
    setReviewError('');
    setReview({
      record: entry.record,
      text: skillToMarkdown(entry.record),
      findings,
      highest,
      warnings: [],
      ignored: [],
      replaces: false,
      existing: { approved: entry.approved, enabled: entry.enabled },
    });
  };

  const toggle = async (entry: SkillEntry, enabled: boolean) => {
    setMessage('');
    const result = await skillStore.setEnabled(entry.record.name, enabled);
    if (!result.ok) setProblem(result.reason);
    else setProblem('');
  };

  return (
    <section className="rounded-lg border border-line px-4 py-3" aria-labelledby="skills-heading" data-testid="skills-settings">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="skills-heading" className="text-sm font-medium text-ink">Skills</h3>
        <Badge tone={activeCount > 0 ? 'success' : 'neutral'} dot>{activeCount} on</Badge>
      </div>
      <p className="mt-1 text-xs text-ink-soft">
        A skill is a short set of written instructions for one kind of question, such as how to review an inherited org. When one is on, the assistant can use it when a question fits, and you can start one yourself with the Skill picker or by typing its name after a slash.
        Skills are text only: they cannot run anything, add tools, or change the org.
      </p>

      <ul className="mt-3 space-y-2" aria-label="Skills">
        {skills.map((entry) => {
          const name = entry.record.name;
          const atLimit = !entry.active && activeCount >= SKILL_LIMITS.activeMax;
          const needsReview = !entry.approved;
          return (
            <li key={name} className="rounded-lg border border-line bg-surface px-3 py-2.5" data-testid={`skill-${name}`}>
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="mono text-sm font-medium text-ink">{name}</span>
                    {entry.record.source === 'builtin' ? <Badge tone="brand">Built in</Badge> : <Badge>Added by you</Badge>}
                    {needsReview ? <Badge tone="warning">Needs your review</Badge> : null}
                  </div>
                  <p className="mt-1 text-xs text-ink-soft">{entry.record.description}</p>
                  <p className="mt-1 text-xs text-ink-faint">{sizeLabel(entry)}</p>
                </div>
                <label className={`flex shrink-0 items-center gap-2 text-xs ${needsReview || atLimit ? 'text-ink-faint' : 'text-ink'}`} title={needsReview ? 'Review it first' : atLimit ? `Up to ${SKILL_LIMITS.activeMax} skills can be on at once` : undefined}>
                  <input
                    type="checkbox"
                    role="switch"
                    aria-label={`Use ${name}`}
                    checked={entry.active}
                    disabled={needsReview || atLimit}
                    onChange={(event) => void toggle(entry, event.target.checked)}
                  />
                  {entry.active ? 'On' : 'Off'}
                </label>
              </div>
              <div className="mt-2 flex flex-wrap gap-2">
                <Button variant="quiet" className="px-2 py-1 text-xs" onClick={() => openExisting(entry)}>{needsReview ? 'Review' : 'View'}</Button>
                {entry.record.source === 'imported' ? (
                  <>
                    <Button variant="quiet" className="px-2 py-1 text-xs" onClick={() => downloadText('SKILL.md', skillToMarkdown(entry.record))}>Download SKILL.md</Button>
                    <Button variant="quiet" className="px-2 py-1 text-xs" onClick={() => setRemoving(name)}>Remove</Button>
                  </>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>

      <div className="mt-4 rounded-lg bg-surface-alt px-3.5 py-3">
        <p className="text-sm font-medium text-ink">Add a skill</p>
        <p className="mt-0.5 text-xs text-ink-soft">
          Choose a SKILL.md file or a skill folder, or paste its text. You will read it before it can be used. Only text files are kept; scripts are never run. {importedCount}/{SKILL_LIMITS.importedMax} added.
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          <Button variant="secondary" onClick={() => fileInput.current?.click()}>Choose a file</Button>
          <Button variant="secondary" onClick={() => folderInput.current?.click()}>Choose a folder</Button>
          <Button variant="quiet" onClick={() => downloadText('SKILL.md', SKILL_TEMPLATE)}>Download a template</Button>
          <input ref={fileInput} type="file" accept=".md,.txt,.zip,text/markdown,text/plain" className="sr-only" tabIndex={-1} aria-hidden="true" data-testid="skill-file-input" onChange={(event) => void onChosen(event)} />
          <input
            ref={folderInput}
            type="file"
            multiple
            className="sr-only"
            tabIndex={-1}
            aria-hidden="true"
            data-testid="skill-folder-input"
            onChange={(event) => void onChosen(event)}
            {...({ webkitdirectory: '' } as Record<string, string>)}
          />
        </div>
        <label htmlFor="skill-paste" className="label-xs mt-3 block">Or paste the skill's text</label>
        <textarea
          id="skill-paste"
          className="input mt-1 min-h-24 w-full font-mono text-xs"
          value={pasted}
          maxLength={SKILL_LIMITS.inputMax}
          spellCheck={false}
          placeholder={'---\nname: reviewing-my-topic\ndescription: What it does. Use when ...\n---\n\nInstructions...'}
          onChange={(event) => setPasted(event.target.value)}
        />
        <div className="mt-2">
          <Button variant="secondary" disabled={pasted.trim().length === 0} onClick={() => void startReview([{ path: 'SKILL.md', text: pasted }])}>Review pasted skill</Button>
        </div>
      </div>

      {problem ? <p className="mt-2 text-xs text-danger" role="alert">{problem}</p> : null}
      {message ? <p className="mt-2 text-xs text-success" role="status">{message}</p> : null}
      {saveFailed ? <p className="mt-2 text-xs text-warning" role="status">Skills could not be saved on this device (browser storage is unavailable), so they will be gone when you close this tab.</p> : null}

      {review ? (
        <SkillReviewDialog
          {...review}
          error={reviewError}
          busy={busy}
          onAdd={(options) => void confirm(options)}
          onClose={() => { setReview(null); setReviewError(''); }}
        />
      ) : null}

      {removing ? (
        <ConfirmDialog
          title={`Remove "${removing}"?`}
          description="The skill is deleted from this browser. You can add it again from its file."
          confirmLabel="Remove"
          onConfirm={() => { void skillStore.remove(removing); setRemoving(null); setMessage(`"${removing}" was removed.`); }}
          onClose={() => setRemoving(null)}
        />
      ) : null}
    </section>
  );
}
