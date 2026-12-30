import { useEffect, useId, useRef, useState } from 'react';
import { connectProvider } from '../../lib/ask/connect.ts';
import { validateBaseUrl } from '../../lib/ask/settings.ts';
import { DEFAULT_ASK_SETTINGS } from '../../lib/ask/types.ts';
import type { AskSettings } from '../../lib/ask/types.ts';
import { Button } from '../ui/index.ts';

type PresetId = 'claude' | 'openai' | 'local' | 'other';

interface Preset {
  id: PresetId;
  label: string;
  provider: AskSettings['provider'];
  baseUrl: string;
  needsKey: boolean;
  keyLink: { href: string; label: string } | null;
  modelHint: string;
}

const PRESETS: Preset[] = [
  { id: 'claude', label: 'Claude', provider: 'anthropic', baseUrl: '', needsKey: true, keyLink: { href: 'https://console.anthropic.com/settings/keys', label: 'Get a key from Anthropic' }, modelHint: DEFAULT_ASK_SETTINGS.model },
  { id: 'openai', label: 'OpenAI', provider: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', needsKey: true, keyLink: { href: 'https://platform.openai.com/api-keys', label: 'Get a key from OpenAI' }, modelHint: 'for example gpt-4.1-mini' },
  { id: 'local', label: 'On this computer', provider: 'openai-compatible', baseUrl: 'http://localhost:11434/v1', needsKey: false, keyLink: null, modelHint: 'for example llama3.1' },
  { id: 'other', label: 'Other', provider: 'openai-compatible', baseUrl: '', needsKey: true, keyLink: null, modelHint: 'the model name your provider lists' },
];

function initialPreset(settings: AskSettings): PresetId {
  if (settings.provider === 'anthropic') return 'claude';
  if (/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])/i.test(settings.baseUrl)) return 'local';
  if (settings.baseUrl.includes('api.openai.com')) return 'openai';
  // An OpenAI-compatible setup with no address yet is still not Claude: the model name it holds would not be one.
  return 'other';
}

interface AskSetupProps {
  settings: AskSettings;
  update: (patch: Partial<AskSettings>) => void;
  /** The question the user typed before connecting, so the button can say it will be asked next. */
  pendingQuestion?: string;
  onConnected: () => void;
  onCancel?: () => void;
}

/**
 * Connect a model without leaving Home. One short form: pick where the model runs, paste
 * a key if it needs one, and DCAT proves the connection works before saving anything.
 * What is sent is stated beside the button, because pressing it is the agreement.
 */
export function AskSetup({ settings, update, pendingQuestion, onConnected, onCancel }: AskSetupProps) {
  const id = useId();
  const formRef = useRef<HTMLFormElement>(null);
  // Opened by a click lower on the page: bring it into view and land on the first thing to fill in.
  useEffect(() => {
    const form = formRef.current;
    if (!form) return;
    form.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    form.querySelector<HTMLInputElement>('input:not([type=checkbox])')?.focus({ preventScroll: true });
  }, []);
  const [presetId, setPresetId] = useState<PresetId>(() => initialPreset(settings));
  const preset = PRESETS.find((candidate) => candidate.id === presetId)!;
  // Reconnecting keeps the model already chosen (a Sonnet stays Sonnet). The default Claude model is shown as the hint instead.
  const [model, setModel] = useState(() => (settings.provider === PRESETS.find((candidate) => candidate.id === presetId)!.provider && settings.model !== DEFAULT_ASK_SETTINGS.model ? settings.model : ''));
  const [baseUrl, setBaseUrl] = useState(settings.baseUrl || preset.baseUrl);
  const [apiKey, setApiKey] = useState('');
  const [remember, setRemember] = useState(settings.rememberKey);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ message: string; hint: string | null } | null>(null);

  const choose = (next: Preset) => {
    // A model name belongs to the kind of provider it was chosen for.
    if (next.provider !== preset.provider) setModel('');
    setPresetId(next.id);
    setBaseUrl(next.baseUrl);
    setProblem(null);
  };

  const effectiveModel = preset.id === 'claude' ? (model.trim() || DEFAULT_ASK_SETTINGS.model) : model.trim();
  const urlCheck = preset.provider === 'openai-compatible' ? validateBaseUrl(baseUrl) : null;
  const missing = !effectiveModel
    ? 'Enter the model name.'
    : urlCheck && !urlCheck.ok
      ? urlCheck.reason
      : preset.needsKey && apiKey.trim().length === 0
        ? 'Paste your API key.'
        : null;

  const submit = async () => {
    if (busy) return;
    if (missing) {
      setProblem({ message: missing, hint: null });
      return;
    }
    setBusy(true);
    setProblem(null);
    const result = await connectProvider(
      {
        // A gateway address saved for Claude is kept; only another kind of provider takes its address from the form.
        draft: { ...settings, provider: preset.provider, baseUrl: preset.provider === 'anthropic' ? (settings.provider === 'anthropic' ? settings.baseUrl : '') : urlCheck?.ok ? urlCheck.url : '', model: effectiveModel },
        apiKey: preset.needsKey ? apiKey : '',
        remember,
      },
      update,
    );
    setBusy(false);
    if (!result.ok) {
      setProblem({ message: result.message, hint: result.hint });
      return;
    }
    setApiKey('');
    onConnected();
  };

  const destination = preset.id === 'local' ? 'the model on this computer' : preset.label === 'Other' ? 'your provider' : preset.label === 'Claude' ? 'Anthropic' : preset.label;

  return (
    <form
      ref={formRef}
      className="space-y-3 rounded-xl border border-brand/25 bg-brand-soft/40 p-4"
      aria-label="Connect a model"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div>
        <p className="text-sm font-semibold text-ink">Connect a model to get answers</p>
        <p className="mt-0.5 text-xs text-ink-soft">Bring your own. It takes under a minute, and DCAT checks the connection before saving anything.</p>
      </div>

      <div role="radiogroup" aria-label="Where the model runs" className="flex flex-wrap gap-2">
        {PRESETS.map((candidate) => (
          <button
            key={candidate.id}
            type="button"
            role="radio"
            aria-checked={candidate.id === presetId}
            className={`rounded-lg border px-3 py-1.5 text-sm ${candidate.id === presetId ? 'border-brand bg-surface font-semibold text-brand' : 'border-line bg-surface text-ink-soft hover:border-brand'}`}
            onClick={() => choose(candidate)}
          >
            {candidate.label}
          </button>
        ))}
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        {preset.id === 'other' ? (
          <div className="sm:col-span-2">
            <label htmlFor={`${id}-url`} className="label-xs mb-1 block">Base URL</label>
            <input id={`${id}-url`} className="input h-10 w-full py-0 text-sm" value={baseUrl} placeholder="https://your-gateway.example.com/v1" autoComplete="off" spellCheck={false} onChange={(event) => setBaseUrl(event.target.value)} />
          </div>
        ) : null}
        {preset.id !== 'claude' ? (
          <div>
            <label htmlFor={`${id}-model`} className="label-xs mb-1 block">Model</label>
            <input id={`${id}-model`} className="input h-10 w-full py-0 text-sm" value={model} placeholder={preset.modelHint} autoComplete="off" spellCheck={false} onChange={(event) => setModel(event.target.value)} />
          </div>
        ) : null}
        {preset.needsKey ? (
          <div className={preset.id === 'claude' ? 'sm:col-span-2' : ''}>
            <label htmlFor={`${id}-key`} className="label-xs mb-1 block">API key</label>
            <input id={`${id}-key`} type="password" className="input h-10 w-full py-0 text-sm" value={apiKey} placeholder="Paste your API key" autoComplete="off" spellCheck={false} onChange={(event) => setApiKey(event.target.value)} />
            {preset.keyLink ? (
              <p className="mt-1 text-xs">
                <a className="text-brand underline underline-offset-2" href={preset.keyLink.href} target="_blank" rel="noopener noreferrer">{preset.keyLink.label}</a>
              </p>
            ) : null}
          </div>
        ) : null}
      </div>

      {preset.id === 'claude' ? (
        <p className="text-xs text-ink-soft">
          Uses {effectiveModel}{effectiveModel === DEFAULT_ASK_SETTINGS.model ? ", the fastest and cheapest Claude" : ""}. You can change the model from the Model menu or in Settings.
        </p>
      ) : null}
      {preset.id === 'local' ? (
        <p className="text-xs text-ink-soft">Start Ollama first, with browser access allowed (<span className="mono">OLLAMA_ORIGINS</span>). Nothing leaves this computer.</p>
      ) : null}

      {preset.needsKey ? (
        <label className="flex items-start gap-2 text-xs text-ink-soft">
          <input type="checkbox" className="mt-0.5" checked={remember} onChange={(event) => setRemember(event.target.checked)} />
          <span>Remember the key on this device (encrypted). Leave this off on a shared computer. Otherwise it is forgotten when you close the tab.</span>
        </label>
      ) : null}

      {problem ? (
        <p role="alert" className="rounded-lg border border-danger/20 bg-danger-soft px-3 py-2 text-xs text-danger">
          <span className="font-medium">{problem.message}</span>{problem.hint ? ` ${problem.hint}` : ''}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="primary" disabled={busy}>
          {busy ? 'Checking the connection…' : pendingQuestion ? 'Connect and ask' : 'Connect'}
        </Button>
        {onCancel ? <Button variant="quiet" onClick={onCancel} disabled={busy}>Not now</Button> : null}
      </div>

      <p className="text-xs text-ink-faint">
        {preset.needsKey
          ? `By connecting, you let DCAT send your questions and short metadata lookups (names, definitions, rules; never customer records) to ${destination}. Your key stays in this browser and goes only there. Their terms apply.`
          : 'Questions and lookups go only to the model on this computer.'}
      </p>
    </form>
  );
}
