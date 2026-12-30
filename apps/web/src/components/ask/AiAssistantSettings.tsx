import { useEffect, useReducer, useState, useSyncExternalStore } from 'react';
import { testConnection } from '../../lib/ask/engine.ts';
import type { ConnectionTest } from '../../lib/ask/engine.ts';
import { checkApiKey, keyStore } from '../../lib/ask/keyStore.ts';
import { assistantStatus } from '../../lib/ask/readiness.ts';
import { clearRequestLog, getLastRequest, subscribeRequestLog } from '../../lib/ask/requestLog.ts';
import { keyMatchesProvider, providerScope, validateBaseUrl } from '../../lib/ask/settings.ts';
import { CLAUDE_MODELS, switchModel } from '../../lib/ask/models.ts';
import { DEFAULT_ASK_SETTINGS } from '../../lib/ask/types.ts';
import type { ProviderId } from '../../lib/ask/types.ts';
import { useAskSettings } from '../../lib/ask/useAskSettings.ts';
import { formatTokens, resetSessionUsage, totalTokens, useSessionUsage } from '../../lib/ask/usage.ts';
import { isHosted } from '../../lib/hosted.ts';
import { Badge, Button, Panel, SectionHeading } from '../ui/index.ts';
import { SkillsSettings } from './SkillsSettings.tsx';

const PRESETS: { label: string; baseUrl: string; note: string }[] = [
  { label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', note: 'Needs an OpenAI API key.' },
  { label: 'Ollama on this computer', baseUrl: 'http://localhost:11434/v1', note: 'Runs a model on this computer, so nothing leaves it. Start Ollama with browser access allowed (OLLAMA_ORIGINS).' },
  { label: 'LM Studio on this computer', baseUrl: 'http://localhost:1234/v1', note: 'Runs a model on this computer. Enable CORS in LM Studio\'s server settings.' },
];

function NumberField({ id, label, help, value, min, max, step = 1, onChange }: {
  id: string; label: string; help: string; value: number; min: number; max: number; step?: number; onChange: (value: number) => void;
}) {
  // Typing is kept as a draft and committed on blur or Enter. Clamping on every
  // keystroke would turn "8" (on the way to 80000) into the minimum and make the
  // field fight the person typing in it.
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    const parsed = Number(draft);
    if (draft.trim() !== '' && Number.isFinite(parsed)) onChange(parsed);
    setDraft(null);
  };
  return (
    <div>
      <label htmlFor={id} className="label-xs mb-1.5 block">{label}</label>
      <input
        id={id}
        type="number"
        inputMode="numeric"
        className="input h-10 w-full py-0 text-sm"
        value={draft ?? String(value)}
        min={min}
        max={max}
        step={step}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            commit();
          }
        }}
      />
      <p className="mt-1 text-xs text-ink-faint">{help} Allowed: {min.toLocaleString()} to {max.toLocaleString()}.</p>
    </div>
  );
}

export function AiAssistantSettings() {
  const [settings, update] = useAskSettings();
  const session = useSessionUsage();
  const lastRequest = useSyncExternalStore(subscribeRequestLog, getLastRequest, getLastRequest);
  const [keyInput, setKeyInput] = useState('');
  const [keyMessage, setKeyMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [hasKey, setHasKey] = useState(() => keyStore.has());
  // Erasing local data clears the key from outside this panel; follow the store when settings change.
  useEffect(() => {
    setHasKey(keyStore.has());
  }, [settings]);
  // The key store is outside React; bump this to re-read where the key now lives.
  const [, refreshKeyState] = useReducer((count: number) => count + 1, 0);
  const [testing, setTesting] = useState(false);
  const [test, setTest] = useState<ConnectionTest | null>(null);
  // The model name is typed as a draft and saved on blur or Enter. Saving every keystroke would put the
  // default back the moment the field was emptied, so it could never be cleared and retyped.
  const [modelDraft, setModelDraft] = useState<string | null>(null);

  if (isHosted()) {
    return (
      <Panel className="xl:col-span-2" aria-labelledby="ai-settings-heading">
        <SectionHeading id="ai-settings-heading" title="AI assistant (bring your own model)" description="Ask questions about this org and get answers drawn from its metadata." />
        <p className="mt-3 rounded-lg bg-surface-alt px-3.5 py-3 text-sm text-ink-soft">
          The assistant runs only when DCAT runs on your own computer, because the hosted site is not allowed to call your AI provider. Run <span className="mono">npx -y @dcat-toolkit/dcat@latest</span> and open <span className="mono">http://127.0.0.1:3847</span> to set it up.
        </p>
      </Panel>
    );
  }

  const status = assistantStatus(settings);
  const urlCheck = settings.baseUrl ? validateBaseUrl(settings.baseUrl) : null;
  const compat = settings.provider === 'openai-compatible';

  const saveKey = async () => {
    const checked = checkApiKey(keyInput);
    if (!checked.ok) {
      setKeyMessage({ tone: 'error', text: checked.message });
      return;
    }
    // Remember which provider and address this key was entered for, so it is never sent anywhere else.
    const scope = providerScope(settings);
    try {
      await keyStore.set(checked.key, settings.rememberKey);
      setKeyInput('');
      setHasKey(true);
      // Saving a key next to the "what is sent" notice above is the agreement to send questions to this provider.
      update({ keyScope: scope, consented: true });
      setKeyMessage({ tone: 'ok', text: settings.rememberKey ? 'Key saved on this device, encrypted.' : 'Key saved for this session.' });
    } catch {
      setKeyMessage({ tone: 'error', text: 'Could not save the key on this device. It will be used for this session only.' });
      await keyStore.set(checked.key, false);
      setHasKey(true);
      update({ keyScope: scope, rememberKey: false, consented: true });
    }
    refreshKeyState();
  };

  const forgetKey = async () => {
    await keyStore.forget();
    setHasKey(false);
    update({ keyScope: '', consented: false });
    setKeyMessage({ tone: 'ok', text: 'Key removed from this browser.' });
    setTest(null);
    refreshKeyState();
  };

  /**
   * Ticking or unticking "remember" must change where the key already saved lives, not
   * only the next one. Otherwise a user who unticks it on a shared computer would still
   * have an encrypted copy left on disk.
   */
  const changeRemember = async (remember: boolean) => {
    update({ rememberKey: remember });
    const held = await keyStore.get();
    if (held) {
      try {
        await keyStore.set(held, remember);
        setKeyMessage({
          tone: 'ok',
          text: remember ? 'The key is now remembered on this device, encrypted.' : 'The key is held for this session only. The saved copy was removed.',
        });
      } catch {
        update({ rememberKey: false });
        setKeyMessage({ tone: 'error', text: 'Could not save the key on this device, so it stays for this session only.' });
      }
    }
    refreshKeyState();
  };

  const commitModel = () => {
    if (modelDraft === null) return;
    const next = modelDraft.trim();
    setModelDraft(null);
    if (next === settings.model) return;
    // Remembered like a model picked on Home, so it is offered there next time.
    update(next ? switchModel(settings, next) : { model: settings.provider === 'anthropic' ? DEFAULT_ASK_SETTINGS.model : '' });
    setTest(null);
  };

  const runTest = async () => {
    setTesting(true);
    setTest(null);
    setTest(await testConnection(settings));
    setTesting(false);
  };

  return (
    <Panel className="xl:col-span-2" aria-labelledby="ai-settings-heading">
      <SectionHeading
        id="ai-settings-heading"
        title="AI assistant (bring your own model)"
        description="Ask questions about this org on the Dashboard. DCAT looks things up in this org's metadata and your model writes the answer, with sources you can open. It is available by default and starts answering as soon as you connect a model."
        action={(
          <Badge tone={status === 'ready' ? 'success' : 'neutral'} dot>
            {status === 'ready' ? 'Ready' : status === 'paused' ? 'Paused' : 'Not connected'}
          </Badge>
        )}
      />

      <div className="mt-4 space-y-5">
        <div className="rounded-lg border border-line bg-surface-alt px-4 py-3 text-sm text-ink-soft">
          <p className="font-medium text-ink">What is sent, and where</p>
          <ul className="mt-1.5 list-disc space-y-1 pl-5 text-xs">
            <li>Your question, and short results from metadata lookups run in this browser (names, definitions, link descriptions), go to <strong>the provider you choose below</strong>. Never to DCAT or its servers.</li>
            <li>No customer or transaction records are in this app, so none can be sent. Segment members and KPI rows are never read.</li>
            <li>Your API key stays in this browser and goes only to your provider. It is not stored unless you ask below.</li>
            <li>For zero data leaving this computer, use a model running locally (Ollama or LM Studio).</li>
          </ul>
        </div>

        <div className="grid gap-4 md:grid-cols-2">
          <div>
            <label htmlFor="ai-provider" className="label-xs mb-1.5 block">Provider</label>
            <select
              id="ai-provider"
              className="input h-10 w-full py-0 text-sm"
              value={settings.provider}
              onChange={(event) => {
                const provider = event.target.value as ProviderId;
                update({ provider, model: provider === 'anthropic' ? DEFAULT_ASK_SETTINGS.model : '', baseUrl: provider === 'anthropic' ? '' : settings.baseUrl });
                setTest(null);
              }}
            >
              <option value="anthropic">Anthropic (Claude)</option>
              <option value="openai-compatible">OpenAI or compatible (OpenAI, Azure OpenAI, Ollama, LM Studio, a company gateway)</option>
            </select>
          </div>

          <div>
            <label htmlFor="ai-model" className="label-xs mb-1.5 block">Model</label>
            <input
              id="ai-model"
              className="input h-10 w-full py-0 text-sm"
              list={compat ? undefined : 'ai-model-options'}
              value={modelDraft ?? settings.model}
              placeholder={compat ? 'The model name your provider lists' : DEFAULT_ASK_SETTINGS.model}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => setModelDraft(event.target.value)}
              onBlur={() => commitModel()}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  commitModel();
                }
              }}
            />
            <datalist id="ai-model-options">{CLAUDE_MODELS.map((model) => <option key={model.id} value={model.id} />)}</datalist>
            <p className="mt-1 text-xs text-ink-faint">
              {compat ? 'A small, fast model is enough: DCAT does the heavy lifting with lookups.' : 'Claude Haiku is the cheapest and is enough for most questions. Sonnet or Opus answer harder ones.'}
            </p>
          </div>
        </div>

        {compat ? (
          <div>
            <label htmlFor="ai-base-url" className="label-xs mb-1.5 block">Base URL</label>
            <input
              id="ai-base-url"
              className="input h-10 w-full py-0 text-sm"
              value={settings.baseUrl}
              placeholder="https://api.openai.com/v1"
              autoComplete="off"
              spellCheck={false}
              aria-invalid={urlCheck ? !urlCheck.ok : undefined}
              onChange={(event) => { update({ baseUrl: event.target.value }); setTest(null); }}
            />
            {urlCheck && !urlCheck.ok ? <p className="mt-1 text-xs text-danger" role="alert">{urlCheck.reason}</p> : null}
            <div className="mt-2 flex flex-wrap gap-2" role="group" aria-label="Fill in a common provider">
              {PRESETS.map((preset) => (
                <button key={preset.label} type="button" className="btn-secondary px-2.5 py-1 text-xs" title={preset.note} onClick={() => { update({ baseUrl: preset.baseUrl }); setTest(null); }}>
                  {preset.label}
                </button>
              ))}
            </div>
            <p className="mt-1 text-xs text-ink-faint">Use https:// (http:// is allowed only for a model on this computer). The provider must allow requests from this page (CORS).</p>
          </div>
        ) : null}

        <div>
          <label htmlFor="ai-key" className="label-xs mb-1.5 block">API key</label>
          <div className="flex flex-wrap gap-2">
            <input
              id="ai-key"
              type="password"
              className="input h-10 min-w-64 flex-1 py-0 text-sm"
              value={keyInput}
              placeholder={hasKey ? 'A key is set. Paste a new one to replace it.' : 'Paste your API key'}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => { setKeyInput(event.target.value); setKeyMessage(null); }}
            />
            <Button variant="secondary" onClick={() => void saveKey()} disabled={keyInput.trim().length === 0}>Save key</Button>
            {hasKey ? <Button variant="quiet" onClick={() => void forgetKey()}>Forget key</Button> : null}
          </div>
          <label className="mt-2 flex items-start gap-2 text-xs text-ink-soft">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={settings.rememberKey}
              onChange={(event) => void changeRemember(event.target.checked)}
            />
            <span>
              Remember the key on this device. It is encrypted with a key the browser will not export, but anyone using this browser profile could use it. Leave this off on shared computers.
            </span>
          </label>
          {hasKey && !keyMatchesProvider(settings) ? (
            <p className="mt-1 text-xs text-danger" role="alert">
              The saved key was entered for a different provider or address. DCAT will not send it here. Enter the key for this provider and save it.
            </p>
          ) : null}
          {keyMessage ? <p className={`mt-1 text-xs ${keyMessage.tone === 'ok' ? 'text-success' : 'text-danger'}`} role="status">{keyMessage.text}</p> : null}
          <p className="mt-1 text-xs text-ink-faint">{hasKey ? (keyStore.hasRemembered() ? 'A key is remembered on this device.' : 'A key is held for this session only.') : 'No key set.'}</p>
        </div>

        <details className="rounded-lg border border-line px-4 py-3">
          <summary className="cursor-pointer text-sm font-medium text-ink">Token budgets</summary>
          <p className="mt-2 text-xs text-ink-soft">These keep a single question, and a whole session, from costing more than you expect. Most questions use a few thousand tokens, mostly served from the provider's cache.</p>
          <div className="mt-3 grid gap-4 sm:grid-cols-2">
            <NumberField id="ai-max-input" label="Input per request" help="Tokens sent in one request. The assistant shrinks old lookups, then stops, before going over." value={settings.maxInputTokens} min={4_000} max={200_000} step={1_000} onChange={(value) => update({ maxInputTokens: value })} />
            <NumberField id="ai-max-output" label="Answer length" help="The longest reply allowed. The depth chosen on Home stays within this." value={settings.maxOutputTokens} min={200} max={8_000} step={100} onChange={(value) => update({ maxOutputTokens: value })} />
            <NumberField id="ai-rounds" label="Lookup rounds per question" help="The most lookups allowed. The depth chosen on Home stays within this." value={settings.maxToolRounds} min={1} max={8} onChange={(value) => update({ maxToolRounds: value })} />
            <NumberField id="ai-session" label="Tokens per session" help="Stops new questions once this many tokens are used. 0 means no limit." value={settings.sessionTokenBudget} min={0} max={5_000_000} step={10_000} onChange={(value) => update({ sessionTokenBudget: value })} />
          </div>
          <p className="mt-3 flex flex-wrap items-center gap-3 text-xs text-ink-soft">
            <span>This session: ≈{formatTokens(totalTokens(session))} tokens across {session.requests} request{session.requests === 1 ? '' : 's'}.</span>
            <button type="button" className="font-semibold text-brand underline underline-offset-2" onClick={resetSessionUsage}>Reset count</button>
          </p>
        </details>

        <div className="flex flex-wrap items-center gap-3">
          <Button variant="secondary" onClick={() => void runTest()} disabled={testing || (compat && !!urlCheck && !urlCheck.ok)}>
            {testing ? 'Testing…' : 'Test connection'}
          </Button>
          {settings.enabled ? (
            <Button variant="quiet" onClick={() => update({ enabled: false })}>Pause the assistant</Button>
          ) : (
            <Button variant="primary" onClick={() => update({ enabled: true })}>Resume the assistant</Button>
          )}
          {test ? (
            <span className={`text-xs ${test.ok ? 'text-success' : 'text-danger'}`} role={test.ok ? 'status' : 'alert'}>
              {test.message}{test.hint ? ` ${test.hint}` : ''}
            </span>
          ) : null}
        </div>

        <SkillsSettings />

        <details className="rounded-lg border border-line px-4 py-3" open={Boolean(lastRequest)}>
          <summary className="cursor-pointer text-sm font-medium text-ink">What was last sent to the provider</summary>
          {lastRequest ? (
            <>
              <p className="mt-2 text-xs text-ink-soft">
                {new Date(lastRequest.at).toLocaleString()} · {lastRequest.model} · {lastRequest.characters.toLocaleString()} characters. This is what the most recent question sent: your question, the model's lookups and what they returned (and any skill text it loaded). If a skill is on, its name and description are shown too, because they go with every question. Left out: your API key, which is added separately and never shown, and DCAT's fixed instructions and lookup definitions, which are the same for every question (their size is shown).
              </p>
              <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap rounded-lg border border-line bg-surface-alt p-3 text-xs text-ink-soft">{lastRequest.text}</pre>
              <Button variant="quiet" className="mt-2 px-2 py-1 text-xs" onClick={clearRequestLog}>Clear this record</Button>
            </>
          ) : (
            <p className="mt-2 text-xs text-ink-soft">Nothing has been sent in this session.</p>
          )}
        </details>
      </div>

    </Panel>
  );
}
