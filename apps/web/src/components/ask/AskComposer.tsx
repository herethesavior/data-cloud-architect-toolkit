import { useEffect, useRef, useState } from 'react';
import { modelChoices, modelLabel, switchModel } from '../../lib/ask/models.ts';
import { EFFORT_PROFILES } from '../../lib/ask/settings.ts';
import { ASK_EFFORTS } from '../../lib/ask/types.ts';
import type { AskEffort, AskSettings } from '../../lib/ask/types.ts';
import { Icon } from '../Icon.tsx';
import { PickerMenu } from './PickerMenu.tsx';

interface AskComposerProps {
  question: string;
  maxLength: number;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onStop: () => void;
  running: boolean;
  settings: AskSettings;
  update: (patch: Partial<AskSettings>) => void;
  /** False until a provider is connected: the pickers give way to a "Connect a model" button. */
  ready: boolean;
  onConnect: () => void;
  /** What the empty box suggests. Built from the org's own records, never a fixed example. */
  placeholder: string;
  /** The box cannot be used yet (no org, or loading failed). It says why in the placeholder. */
  disabled?: boolean;
  /** Skills that are on. The picker appears only when there is at least one. */
  skills?: { name: string; description: string }[];
  /** The skill chosen for the next questions; null lets the assistant choose. */
  skillName?: string | null;
  onSkillChange?: (name: string | null) => void;
}

const AUTO_SKILL = '__auto__';

/**
 * One rounded box like the chat apps people already know: the question on top, and under it the
 * model, the depth, and a round send button. Pickers appear only once a model is connected.
 */
export function AskComposer({ question, maxLength, onChange, onSubmit, onStop, running, settings, update, ready, onConnect, placeholder, disabled = false, skills = [], skillName = null, onSkillChange }: AskComposerProps) {
  const box = useRef<HTMLTextAreaElement>(null);
  const [other, setOther] = useState('');

  // Grow with the text, up to about eight lines, then scroll.
  useEffect(() => {
    const element = box.current;
    if (!element) return;
    element.style.height = 'auto';
    element.style.height = `${Math.min(element.scrollHeight, 200)}px`;
  }, [question]);

  const depth = EFFORT_PROFILES[settings.effort];

  return (
    <div className="rounded-2xl border border-line bg-surface shadow-sm transition focus-within:border-brand focus-within:ring-2 focus-within:ring-brand/20">
      <label htmlFor="ask-question" className="sr-only">Your question</label>
      <textarea
        id="ask-question"
        ref={box}
        className="block max-h-[200px] min-h-[3.75rem] w-full resize-none rounded-t-2xl bg-transparent px-4 pb-1 pt-3.5 text-lead text-ink placeholder:text-ink-faint focus:outline-none"
        rows={2}
        maxLength={maxLength}
        value={question}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          // Enter sends, Shift+Enter adds a line; Ctrl or Cmd + Enter also sends.
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            onSubmit();
          }
        }}
      />
      <div className="flex flex-wrap items-center gap-1 px-2.5 pb-2.5 pt-1">
        {ready ? (
          <>
            <PickerMenu
              label="Model"
              valueLabel={modelLabel(settings.model)}
              options={modelChoices(settings)}
              selectedId={settings.model}
              onSelect={(id) => update(switchModel(settings, id))}
              footer={(close) => (
                <form
                  className="flex items-center gap-1.5 pb-1"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (!other.trim()) return;
                    update(switchModel(settings, other));
                    setOther('');
                    close();
                  }}
                >
                  <label htmlFor="ask-other-model" className="sr-only">Use another model</label>
                  <input
                    id="ask-other-model"
                    className="input h-8 min-w-0 flex-1 py-0 text-xs"
                    placeholder="Use another model name"
                    value={other}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => setOther(event.target.value)}
                  />
                  <button type="submit" className="btn-secondary px-2.5 py-1 text-xs" disabled={!other.trim()}>Use</button>
                </form>
              )}
            />
            <PickerMenu
              label="Depth"
              valueLabel={depth.label}
              options={ASK_EFFORTS.map((effort: AskEffort) => ({ id: effort, label: EFFORT_PROFILES[effort].label, description: EFFORT_PROFILES[effort].hint }))}
              selectedId={settings.effort}
              onSelect={(id) => update({ effort: id as AskEffort })}
            />
            {skills.length > 0 && onSkillChange ? (
              <PickerMenu
                label="Skill"
                valueLabel={skillName ?? 'Auto'}
                showLabel
                options={[
                  { id: AUTO_SKILL, label: 'Auto', description: 'The assistant uses a skill only when a question fits one.' },
                  ...skills.map((skill) => ({ id: skill.name, label: skill.name, description: skill.description })),
                ]}
                selectedId={skillName ?? AUTO_SKILL}
                onSelect={(id) => onSkillChange(id === AUTO_SKILL ? null : id)}
              />
            ) : null}
          </>
        ) : (
          <button
            type="button"
            className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold text-brand hover:bg-brand-soft"
            onClick={onConnect}
          >
            <Icon name="plug" size={13} />
            Connect a model
          </button>
        )}

        <span className="ml-auto flex items-center gap-2">
          <span className="hidden text-xs text-ink-faint sm:inline">Enter to send · Shift+Enter for a new line</span>
          {running ? (
            <button type="button" aria-label="Stop" title="Stop" className="grid size-9 place-items-center rounded-full bg-ink text-surface hover:opacity-90" onClick={onStop}>
              <span aria-hidden="true" className="block size-3 rounded-sm bg-current" />
            </button>
          ) : (
            <button
              type="button"
              aria-label="Ask"
              title="Ask"
              className="grid size-9 place-items-center rounded-full bg-brand text-on-brand transition hover:bg-brand-strong disabled:cursor-not-allowed disabled:opacity-35"
              disabled={disabled || question.trim().length === 0}
              onClick={onSubmit}
            >
              <Icon name="arrowRight" size={17} className="-rotate-90" />
            </button>
          )}
        </span>
      </div>
    </div>
  );
}
