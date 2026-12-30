// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { keyStore } from '../../lib/ask/keyStore.ts';
import { clearRequestLog, withRequestLog } from '../../lib/ask/requestLog.ts';
import { ASK_SETTINGS_KEY, loadAskSettings, resetAskSettingsCache } from '../../lib/ask/settings.ts';
import { recordUsage, resetSessionUsage } from '../../lib/ask/usage.ts';
import { AiAssistantSettings } from './AiAssistantSettings.tsx';

const engine = vi.hoisted(() => ({ testConnection: vi.fn() }));
const hosted = vi.hoisted(() => ({ value: false }));
vi.mock('../../lib/ask/engine.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/ask/engine.ts')>()),
  testConnection: engine.testConnection,
}));
vi.mock('../../lib/hosted.ts', () => ({ isHosted: () => hosted.value }));

const KEY = 'sk-test-0123456789abcdefghij';

beforeEach(() => {
  localStorage.clear();
  resetAskSettingsCache();
  resetSessionUsage();
  clearRequestLog();
  hosted.value = false;
  engine.testConnection.mockReset();
});
afterEach(async () => {
  cleanup();
  await keyStore.forget();
});

const stored = () => loadAskSettings();

describe('AI assistant settings', () => {
  it('is available from the start, not connected, and says plainly what is sent and where', () => {
    render(<AiAssistantSettings />);
    expect(screen.getByText('Not connected')).toBeInTheDocument();
    expect(screen.getByText(/What is sent, and where/)).toBeInTheDocument();
    expect(screen.getByText(/No customer or transaction records are in this app/)).toBeInTheDocument();
    expect(screen.getByText(/use a model running locally/)).toBeInTheDocument();
    expect(stored()).toMatchObject({ enabled: true, consented: false });
  });

  it('saving a key is the agreement to send questions, and forgetting it withdraws that', async () => {
    render(<AiAssistantSettings />);
    expect(stored().consented).toBe(false);
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: KEY } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    await screen.findByText('Key saved for this session.');
    expect(stored().consented).toBe(true);
    expect(screen.getByText('Ready')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Forget key' }));
    await screen.findByText('Key removed from this browser.');
    expect(stored().consented).toBe(false);
    expect(screen.getByText('Not connected')).toBeInTheDocument();
  });

  it('can be paused and resumed without losing the key', async () => {
    render(<AiAssistantSettings />);
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: KEY } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    await screen.findByText('Key saved for this session.');

    fireEvent.click(screen.getByRole('button', { name: 'Pause the assistant' }));
    expect(stored().enabled).toBe(false);
    expect(screen.getByText('Paused')).toBeInTheDocument();
    expect(keyStore.has()).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Resume the assistant' }));
    expect(stored().enabled).toBe(true);
    expect(screen.getByText('Ready')).toBeInTheDocument();
  });

  it('switches providers, clears the model, and shows the address only where it applies', () => {
    render(<AiAssistantSettings />);
    expect(screen.queryByLabelText('Base URL')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Model')).toHaveValue('claude-haiku-5-5');

    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'openai-compatible' } });
    expect(stored().provider).toBe('openai-compatible');
    expect(screen.getByLabelText('Model')).toHaveValue('');
    expect(screen.getByLabelText('Base URL')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'anthropic' } });
    expect(screen.getByLabelText('Model')).toHaveValue('claude-haiku-5-5');
    expect(screen.queryByLabelText('Base URL')).not.toBeInTheDocument();
  });

  it('checks the address as it is typed and fills in common providers', () => {
    render(<AiAssistantSettings />);
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'openai-compatible' } });

    fireEvent.change(screen.getByLabelText('Base URL'), { target: { value: 'http://api.example.com/v1' } });
    expect(screen.getByRole('alert')).toHaveTextContent('Use an https:// URL');
    expect(screen.getByLabelText('Base URL')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('button', { name: 'Test connection' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Ollama on this computer' }));
    expect(screen.getByLabelText('Base URL')).toHaveValue('http://localhost:11434/v1');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Test connection' })).toBeEnabled();
  });

  it('holds a key for the session by default and never writes it to storage', async () => {
    render(<AiAssistantSettings />);
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: `  ${KEY}  ` } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));

    expect(await screen.findByText(/held for this session only/)).toBeInTheDocument();
    expect(keyStore.has()).toBe(true);
    expect(keyStore.hasRemembered()).toBe(false);
    expect(screen.getByLabelText('API key')).toHaveValue('');
    const everything = JSON.stringify({ ...localStorage });
    expect(everything).not.toContain(KEY);
    expect(everything).not.toContain('sk-test');
    expect(document.body.textContent).not.toContain(KEY);
  });

  it('never shows the key and masks it while typing', () => {
    render(<AiAssistantSettings />);
    expect(screen.getByLabelText('API key')).toHaveAttribute('type', 'password');
    expect(screen.getByLabelText('API key')).toHaveAttribute('autocomplete', 'off');
  });

  it('rejects a key with spaces or line breaks before saving it', async () => {
    render(<AiAssistantSettings />);
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-abc def' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    expect(await screen.findByText(/contains spaces/)).toBeInTheDocument();
    expect(keyStore.has()).toBe(false);
  });

  it('forgets the key on request', async () => {
    render(<AiAssistantSettings />);
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: KEY } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    await screen.findByText(/held for this session only/);
    fireEvent.click(screen.getByRole('button', { name: 'Forget key' }));
    expect(await screen.findByText('Key removed from this browser.')).toBeInTheDocument();
    expect(keyStore.has()).toBe(false);
    expect(screen.queryByRole('button', { name: 'Forget key' })).not.toBeInTheDocument();
  });

  it('records the remember choice and warns about shared computers', () => {
    render(<AiAssistantSettings />);
    const remember = screen.getByRole('checkbox', { name: /Remember the key on this device/ });
    expect(remember).not.toBeChecked();
    expect(screen.getByText(/Leave this off on shared computers/)).toBeInTheDocument();
    fireEvent.click(remember);
    expect(stored().rememberKey).toBe(true);
  });

  it('moves an already saved key when "remember" is ticked or unticked, not just the next one', async () => {
    const set = vi.spyOn(keyStore, 'set');
    render(<AiAssistantSettings />);
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: KEY } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    await screen.findByText('Key saved for this session.');
    set.mockClear();

    set.mockResolvedValueOnce(undefined);
    fireEvent.click(screen.getByRole('checkbox', { name: /Remember the key on this device/ }));
    expect(await screen.findByText('The key is now remembered on this device, encrypted.')).toBeInTheDocument();
    expect(set).toHaveBeenLastCalledWith(KEY, true);

    set.mockResolvedValueOnce(undefined);
    fireEvent.click(screen.getByRole('checkbox', { name: /Remember the key on this device/ }));
    expect(await screen.findByText('The key is held for this session only. The saved copy was removed.')).toBeInTheDocument();
    expect(set).toHaveBeenLastCalledWith(KEY, false);
    expect(stored().rememberKey).toBe(false);
    set.mockRestore();
  });

  it('reverts "remember" and says so when the key cannot be saved on this device', async () => {
    render(<AiAssistantSettings />);
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: KEY } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    await screen.findByText('Key saved for this session.');

    // IndexedDB is unavailable in this environment, so remembering genuinely fails.
    fireEvent.click(screen.getByRole('checkbox', { name: /Remember the key on this device/ }));
    expect(await screen.findByText(/stays for this session only/)).toBeInTheDocument();
    expect(stored().rememberKey).toBe(false);
    expect(keyStore.hasRemembered()).toBe(false);
    expect(keyStore.has()).toBe(true);
  });

  it('ties a saved key to its provider and refuses to offer it to another', async () => {
    render(<AiAssistantSettings />);
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: KEY } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    await screen.findByText('Key saved for this session.');
    expect(stored().keyScope).toBe('anthropic|api.anthropic.com');
    expect(screen.queryByText(/entered for a different provider/)).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'openai-compatible' } });
    fireEvent.click(screen.getByRole('button', { name: 'OpenAI' }));
    expect(await screen.findByText(/entered for a different provider or address/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Forget key' }));
    await screen.findByText('Key removed from this browser.');
    expect(stored().keyScope).toBe('');
    expect(screen.queryByText(/entered for a different provider/)).not.toBeInTheDocument();
  });

  it('tests the connection and reports both success and a fixable failure', async () => {
    render(<AiAssistantSettings />);
    engine.testConnection.mockResolvedValueOnce({ ok: true, message: 'Connected. claude-haiku-5-5 answered.', hint: null, usage: null });
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    expect(await screen.findByRole('status', { name: '' })).toHaveTextContent('Connected. claude-haiku-5-5 answered.');

    engine.testConnection.mockResolvedValueOnce({ ok: false, message: 'The provider did not accept the API key.', hint: 'Check the key in Settings.', usage: null });
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('The provider did not accept the API key. Check the key in Settings.'));
  });

  it('keeps budgets within safe bounds once the value is committed', () => {
    render(<AiAssistantSettings />);
    fireEvent.click(screen.getByText('Token budgets'));
    const commit = (label: string, value: string) => {
      const input = screen.getByLabelText(label);
      fireEvent.change(input, { target: { value } });
      fireEvent.blur(input);
    };
    commit('Input per request', '50');
    expect(stored().maxInputTokens).toBe(4_000);
    commit('Lookup rounds per question', '99');
    expect(stored().maxToolRounds).toBe(8);
    commit('Tokens per session', '0');
    expect(stored().sessionTokenBudget).toBe(0);
  });

  it('lets a number be typed digit by digit without fighting the person typing', () => {
    render(<AiAssistantSettings />);
    fireEvent.click(screen.getByText('Token budgets'));
    const input = screen.getByLabelText('Input per request') as HTMLInputElement;
    expect(input.value).toBe('24000');

    // "8" on the way to 80000 is below the minimum; it must not be rewritten mid-typing.
    fireEvent.change(input, { target: { value: '' } });
    expect(input.value).toBe('');
    fireEvent.change(input, { target: { value: '8' } });
    expect(input.value).toBe('8');
    fireEvent.change(input, { target: { value: '80000' } });
    expect(stored().maxInputTokens).toBe(24_000);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(stored().maxInputTokens).toBe(80_000);
    expect(input.value).toBe('80000');
  });

  it('puts the previous value back when a number field is left empty', () => {
    render(<AiAssistantSettings />);
    fireEvent.click(screen.getByText('Token budgets'));
    const input = screen.getByLabelText('Answer length') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.blur(input);
    expect(input.value).toBe('4000');
    expect(stored().maxOutputTokens).toBe(4_000);
  });

  it('states the allowed range of each budget', () => {
    render(<AiAssistantSettings />);
    fireEvent.click(screen.getByText('Token budgets'));
    expect(screen.getByText(/Allowed: 4,000 to 200,000\./)).toBeInTheDocument();
  });

  it('shows this session\'s token use and lets the user reset it', () => {
    recordUsage({ inputTokens: 1_000, outputTokens: 500, cachedInputTokens: 2_500, cacheWriteTokens: 0 });
    render(<AiAssistantSettings />);
    fireEvent.click(screen.getByText('Token budgets'));
    expect(screen.getByText(/This session: ≈4\.0k tokens across 1 request\./)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reset count' }));
    expect(screen.getByText(/This session: ≈0 tokens across 0 requests\./)).toBeInTheDocument();
  });

  it('shows exactly what was last sent, and lets the user clear that record', async () => {
    render(<AiAssistantSettings />);
    expect(screen.getByText('Nothing has been sent in this session.')).toBeInTheDocument();

    const provider = withRequestLog({ id: 'anthropic', complete: async () => ({ text: 'ok', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0 }, stopReason: 'end' as const }) }, 'claude-haiku-5-5');
    await provider.complete({
      system: 'FIXED',
      tools: [{ name: 'find_objects', description: 'd', inputSchema: { type: 'object', properties: {} } }],
      messages: [{ role: 'user', content: 'Question: how is it built?' }],
      maxOutputTokens: 100,
    });
    const record = await screen.findByText(/Question: how is it built\?/);
    expect(record.textContent).toContain('find_objects');
    expect(record.textContent).toContain('Fixed instructions: 5 characters');
    expect(screen.getByText(/Left out: your API key, which is added separately and never shown, and DCAT's fixed instructions/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Clear this record' }));
    expect(screen.getByText('Nothing has been sent in this session.')).toBeInTheDocument();
  });

  it('is unavailable on the hosted site, with the way to run it locally', () => {
    hosted.value = true;
    render(<AiAssistantSettings />);
    expect(screen.getByText(/runs only when DCAT runs on your own computer/)).toBeInTheDocument();
    expect(screen.getByText('npx -y @dcat-toolkit/dcat@latest')).toBeInTheDocument();
    expect(screen.queryByLabelText('API key')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pause the assistant' })).not.toBeInTheDocument();
  });

  it('never persists anything key-like in the settings record', () => {
    render(<AiAssistantSettings />);
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'my-model' } });
    fireEvent.blur(screen.getByLabelText('Model'));
    const raw = localStorage.getItem(ASK_SETTINGS_KEY) ?? '';
    expect(raw).toContain('my-model');
    expect(raw.toLowerCase()).not.toMatch(/apikey|api_key|secret|token":"|sk-/);
  });
});

describe('the model field', () => {
  it('can be cleared and retyped, and is saved when the field is left or Enter is pressed', () => {
    render(<AiAssistantSettings />);
    const field = screen.getByLabelText('Model');
    fireEvent.change(field, { target: { value: '' } });
    // Nothing snaps back while typing.
    expect(field).toHaveValue('');
    fireEvent.change(field, { target: { value: 'claude-sonnet-5-5' } });
    expect(field).toHaveValue('claude-sonnet-5-5');
    expect(localStorage.getItem(ASK_SETTINGS_KEY) ?? '').not.toContain('claude-sonnet-5-5');
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(localStorage.getItem(ASK_SETTINGS_KEY)).toContain('claude-sonnet-5-5');
  });

  it('remembers a model typed here so it is offered on Home next time, and goes back to the default when left empty', () => {
    render(<AiAssistantSettings />);
    const field = screen.getByLabelText('Model');
    fireEvent.change(field, { target: { value: 'claude-opus-5-5' } });
    fireEvent.blur(field);
    const saved = JSON.parse(localStorage.getItem(ASK_SETTINGS_KEY) ?? '{}') as { model: string; recentModels: string[] };
    expect(saved.model).toBe('claude-opus-5-5');
    expect(saved.recentModels).toContain('claude-haiku-5-5');
    fireEvent.change(field, { target: { value: '   ' } });
    fireEvent.blur(field);
    expect((JSON.parse(localStorage.getItem(ASK_SETTINGS_KEY) ?? '{}') as { model: string }).model).toBe('claude-haiku-5-5');
  });
});
