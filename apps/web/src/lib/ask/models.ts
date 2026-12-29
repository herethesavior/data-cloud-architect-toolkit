import type { AskSettings } from './types.ts';

export interface ModelChoice {
  id: string;
  label: string;
  description: string;
}

/** Claude models offered in the picker. Any other name can be typed in. */
export const CLAUDE_MODELS: readonly ModelChoice[] = [
  { id: 'claude-haiku-5-5', label: 'Claude Haiku', description: 'Fastest and lowest cost. Right for most questions.' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet', description: 'Balanced speed and quality.' },
  { id: 'claude-opus-5-5', label: 'Claude Opus', description: 'Most capable, for the hardest questions.' },
];

/** What to show for the current model: a friendly name for known Claude models, the raw name otherwise. */
export function modelLabel(model: string): string {
  return CLAUDE_MODELS.find((choice) => choice.id === model)?.label ?? (model.trim() || 'Choose a model');
}

/** The choices in the picker for the connected provider. The current model is always among them. */
export function modelChoices(settings: Pick<AskSettings, 'provider' | 'model' | 'recentModels'>): ModelChoice[] {
  const current = settings.model.trim();
  if (settings.provider === 'anthropic') {
    const known = [...CLAUDE_MODELS];
    return current && !known.some((choice) => choice.id === current)
      ? [{ id: current, label: current, description: 'Custom model' }, ...known]
      : known;
  }
  const names = [current, ...settings.recentModels].filter((name, index, all) => name && all.indexOf(name) === index);
  return names.map((name) => ({ id: name, label: name, description: name === current ? 'Current model' : 'Used before' }));
}

/** The settings change that switches to `model`, remembering it for providers without a fixed list. */
export function switchModel(settings: Pick<AskSettings, 'model' | 'recentModels'>, model: string): Pick<AskSettings, 'model' | 'recentModels'> {
  const next = model.trim().slice(0, 120);
  if (!next) return { model: settings.model, recentModels: settings.recentModels };
  const recent = [settings.model, ...settings.recentModels].map((name) => name.trim()).filter((name) => name && name !== next);
  return { model: next, recentModels: [...new Set(recent)].slice(0, 5) };
}
