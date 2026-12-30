// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { demoInventory, demoOrgs } from '@dcat/test-fixtures';
import { parseAnswerBlocks } from '../../lib/ask/answerBlocks.ts';
import { keyStore } from '../../lib/ask/keyStore.ts';
import type { AskResult } from '../../lib/ask/orchestrator.ts';
import { resetAskSettingsCache, saveAskSettings } from '../../lib/ask/settings.ts';
import { AskError, DEFAULT_ASK_SETTINGS, EMPTY_USAGE } from '../../lib/ask/types.ts';
import { resetSessionUsage } from '../../lib/ask/usage.ts';
import { createWorkspaceContext } from '../../lib/workspace.ts';
import { AskPanel, suggestQuestions } from './AskPanel.tsx';

const engine = vi.hoisted(() => ({ askQuestion: vi.fn() }));
const hosted = vi.hoisted(() => ({ value: false }));
vi.mock('../../lib/ask/engine.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/ask/engine.ts')>()),
  askQuestion: engine.askQuestion,
}));
vi.mock('../../lib/hosted.ts', () => ({ isHosted: () => hosted.value }));
const connect = vi.hoisted(() => ({ connectProvider: vi.fn() }));
vi.mock('../../lib/ask/connect.ts', () => ({ connectProvider: connect.connectProvider }));

const context = createWorkspaceContext('live', { ...demoOrgs[0]!, alias: 'prod-org', orgId: '00DXX0000001PROD' })!;

function answer(overrides: Partial<AskResult> = {}): AskResult {
  const segments = [
    { type: 'text' as const, text: 'It keeps only **completed** orders, via ' },
    { type: 'citation' as const, text: 'Enrich Order Items', focus: { kind: 'transform' as const, apiName: 'Enrich_Order_Items__dtm' } },
    { type: 'text' as const, text: '.\n- first detail\n- second detail' },
  ];
  return {
    question: 'q',
    answer: 'raw',
    report: { segments, verified: 1, rejected: [] },
    timeline: [
      { type: 'thought' as const, text: 'I will read how the transform filters.' },
      { type: 'step' as const, id: 't1', text: 'Reading how Enrich_Order_Items__dtm is built', summary: 'Explained transform Enrich_Order_Items__dtm: 13 steps', isError: false },
    ],
    trace: [{ id: 't1', name: 'explain_transform', input: {}, summary: 'Explained transform Enrich_Order_Items__dtm: 13 steps', isError: false, evidence: ['transform:Enrich_Order_Items__dtm'] }],
    usage: { ...EMPTY_USAGE, inputTokens: 900, outputTokens: 200, cachedInputTokens: 2_400 },
    calls: 2,
    stoppedBy: null,
    grounded: true,
    caveats: ['This answer is about the sample inventory, not a live org.'],
    snapshot: { generatedAt: demoInventory.generatedAt, phase: 'complete', doneFamilies: 14, totalFamilies: 14, liveCount: 0 },
    ...overrides,
  };
}

function renderPanel() {
  const onNavigate = vi.fn();
  const onFocusObject = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AskPanel context={context} inventory={demoInventory} onNavigate={onNavigate} onFocusObject={onFocusObject} />
    </QueryClientProvider>,
  );
  return { onNavigate, onFocusObject };
}

/** A connected assistant: consent given and (in the tests below) a key saved. */
const turnOn = (patch: Record<string, unknown> = {}) => saveAskSettings({ ...DEFAULT_ASK_SETTINGS, enabled: true, consented: true, ...patch });

beforeEach(() => {
  localStorage.clear();
  resetAskSettingsCache();
  resetSessionUsage();
  hosted.value = false;
  engine.askQuestion.mockReset();
  connect.connectProvider.mockReset();
});
afterEach(async () => {
  cleanup();
  await keyStore.forget();
});

describe('Ask panel: availability', () => {
  it('is on from the start: the question box is there, and nothing is sent until a model is connected', () => {
    renderPanel();
    expect(screen.getByLabelText('Your question')).toBeInTheDocument();
    expect(screen.getByText('Not connected')).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: 'Connect a model' })).not.toBeInTheDocument();
    expect(engine.askQuestion).not.toHaveBeenCalled();
  });

  it('keeps the question and opens the connect form right there when asked before connecting', () => {
    renderPanel();
    fireEvent.change(screen.getByLabelText('Your question'), { target: { value: 'How is Enrich Order Items built?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
    expect(screen.getByRole('form', { name: 'Connect a model' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Connect and ask' })).toBeInTheDocument();
    expect(screen.getByLabelText('Your question')).toHaveValue('How is Enrich Order Items built?');
    expect(engine.askQuestion).not.toHaveBeenCalled();
  });

  it('connects, then asks the waiting question without making the user retype it', async () => {
    connect.connectProvider.mockImplementation(async (_request: unknown, update: (patch: Record<string, unknown>) => void) => {
      await keyStore.set('sk-test-0123456789abcdefghij', false);
      update({ consented: true, keyScope: 'anthropic|api.anthropic.com' });
      return { ok: true, message: 'Connected.', hint: null, usage: null };
    });
    engine.askQuestion.mockResolvedValue(answer());
    renderPanel();
    fireEvent.change(screen.getByLabelText('Your question'), { target: { value: 'How is Enrich Order Items built?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-test-0123456789abcdefghij' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect and ask' }));

    await screen.findByRole('region', { name: 'Answer' });
    expect(connect.connectProvider).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: 'sk-test-0123456789abcdefghij', draft: expect.objectContaining({ provider: 'anthropic' }) }),
      expect.any(Function),
    );
    expect(engine.askQuestion).toHaveBeenCalledWith(expect.objectContaining({ question: 'How is Enrich Order Items built?' }));
    expect(screen.queryByRole('form', { name: 'Connect a model' })).not.toBeInTheDocument();
  });

  it('shows why a connection failed, keeps the form open, and does not ask', async () => {
    connect.connectProvider.mockResolvedValue({ ok: false, message: 'The provider did not accept the API key.', hint: 'Check the key.', usage: null });
    renderPanel();
    fireEvent.change(screen.getByLabelText('Your question'), { target: { value: 'Anything' } });
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-test-wrong-0123456789' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect and ask' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The provider did not accept the API key. Check the key.');
    expect(screen.getByRole('form', { name: 'Connect a model' })).toBeInTheDocument();
    expect(engine.askQuestion).not.toHaveBeenCalled();
  });

  it('asks for the missing key without calling the provider, and never offers a key from another provider', async () => {
    turnOn({ provider: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', model: 'm', keyScope: 'anthropic|api.anthropic.com' });
    await keyStore.set('sk-test-0123456789abcdefghij', false);
    renderPanel();
    fireEvent.change(screen.getByLabelText('Your question'), { target: { value: 'Hello?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
    expect(screen.getByRole('form', { name: 'Connect a model' })).toBeInTheDocument();
    expect(engine.askQuestion).not.toHaveBeenCalled();
  });

  it('explains that the hosted site cannot call a model, and offers no input', () => {
    hosted.value = true;
    renderPanel();
    expect(screen.getByText(/works when you run DCAT on your own computer/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Your question')).not.toBeInTheDocument();
  });

  it('can be paused, says nothing is sent while paused, and resumes', () => {
    turnOn({ enabled: false });
    renderPanel();
    expect(screen.getByText(/paused\. No questions are sent anywhere/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Your question')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    expect(screen.getByLabelText('Your question')).toBeInTheDocument();
  });

  it('does not need a key or consent for a model running on this computer', async () => {
    engine.askQuestion.mockResolvedValue(answer());
    saveAskSettings({ ...DEFAULT_ASK_SETTINGS, provider: 'openai-compatible', baseUrl: 'http://localhost:11434/v1', model: 'llama3' });
    renderPanel();
    expect(screen.queryByText('Not connected')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Your question'), { target: { value: 'Hello?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
    await screen.findByRole('region', { name: 'Answer' });
    expect(screen.queryByRole('form', { name: 'Connect a model' })).not.toBeInTheDocument();
  });
});

describe('Ask panel: asking', () => {
  beforeEach(async () => {
    turnOn();
    await keyStore.set('sk-test-0123456789abcdefghij', false);
  });

  it('shows the answer with verified source links, limits, how it was found, and usage', async () => {
    engine.askQuestion.mockResolvedValue(answer());
    const { onFocusObject } = renderPanel();
    fireEvent.change(screen.getByLabelText('Your question'), { target: { value: 'How is Enrich Order Items built?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));

    const region = await screen.findByRole('region', { name: 'Answer' });
    expect(within(region).getByText('completed').tagName).toBe('STRONG');
    const source = within(region).getByRole('link', { name: 'Enrich Order Items' });
    expect(source).toHaveAttribute('href', expect.stringContaining('/data-transforms?focus='));
    fireEvent.click(source);
    expect(onFocusObject).toHaveBeenCalledWith({ kind: 'transform', apiName: 'Enrich_Order_Items__dtm' });
    expect(within(region).getAllByRole('listitem').map((item) => item.textContent)).toEqual(
      expect.arrayContaining(['first detail', 'second detail']),
    );

    expect(within(region).getByRole('list', { name: 'Limits of this answer' })).toHaveTextContent('sample inventory');
    fireEvent.click(within(region).getByText(/How this was found \(1 lookup\)/));
    expect(within(region).getByRole('list', { name: 'Lookups' })).toHaveTextContent('Explained transform Enrich_Order_Items__dtm: 13 steps');
    expect(within(region).getByText(/≈3\.5k tokens \(2\.4k from cache\) · 2 requests/)).toBeInTheDocument();
    expect(engine.askQuestion).toHaveBeenCalledWith(expect.objectContaining({ question: 'How is Enrich Order Items built?', prior: [] }));
  });

  it('runs an example question with one click, built from what this org contains', async () => {
    engine.askQuestion.mockResolvedValue(answer());
    renderPanel();
    const examples = within(screen.getByRole('group', { name: 'Example questions' })).getAllByRole('button');
    expect(examples.map((button) => button.textContent)).toEqual(suggestQuestions(demoInventory));
    fireEvent.click(examples[0]!);
    await screen.findByRole('region', { name: 'Answer' });
    expect(engine.askQuestion).toHaveBeenCalledWith(expect.objectContaining({ question: examples[0]!.textContent }));
  });

  it('passes recent turns on, so a follow-up has context, and submits with Ctrl+Enter', async () => {
    engine.askQuestion.mockResolvedValue(answer());
    renderPanel();
    const box = screen.getByLabelText('Your question');
    fireEvent.change(box, { target: { value: 'First question' } });
    fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true });
    await screen.findByRole('region', { name: 'Answer' });

    fireEvent.change(box, { target: { value: 'And its schedule?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
    await waitFor(() => expect(engine.askQuestion).toHaveBeenCalledTimes(2));
    const second = engine.askQuestion.mock.calls[1]![0] as { prior: Array<{ question: string; answer: string }> };
    expect(second.prior).toHaveLength(1);
    expect(second.prior[0]!.question).toBe('First question');
    expect(second.prior[0]!.answer).toContain('It keeps only completed orders, via Enrich Order Items.');
  });

  it('shows a clear error with a way to fix it, and no stale answer', async () => {
    engine.askQuestion.mockRejectedValue(new AskError('auth', 'The provider did not accept the API key.', 'Check the key in Settings.'));
    const { onNavigate } = renderPanel();
    fireEvent.change(screen.getByLabelText('Your question'), { target: { value: 'Anything' } });
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The provider did not accept the API key.');
    expect(alert).toHaveTextContent('Check the key in Settings.');
    expect(screen.queryByRole('region', { name: 'Answer' })).not.toBeInTheDocument();
    fireEvent.click(within(alert).getByRole('button', { name: 'Open Settings' }));
    expect(onNavigate).toHaveBeenCalledWith('settings');
  });

  it('offers to reconnect right there when the key or model is rejected', async () => {
    engine.askQuestion.mockRejectedValue(new AskError('auth', 'The provider did not accept the API key.'));
    renderPanel();
    fireEvent.change(screen.getByLabelText('Your question'), { target: { value: 'Anything' } });
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
    fireEvent.click(within(await screen.findByRole('alert')).getByRole('button', { name: 'Reconnect' }));
    expect(screen.getByRole('form', { name: 'Connect a model' })).toBeInTheDocument();
  });

  it('turns an unexpected failure into a calm message, never a stack trace', async () => {
    engine.askQuestion.mockRejectedValue(new Error('kaboom at line 12 sk-test-0123456789abcdefghij'));
    renderPanel();
    fireEvent.change(screen.getByLabelText('Your question'), { target: { value: 'Anything' } });
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Something went wrong while asking.');
    expect(alert.textContent).not.toContain('kaboom');
    expect(alert.textContent).not.toContain('sk-test');
  });

  it('can be stopped, and stopping is not an error', async () => {
    engine.askQuestion.mockImplementation(({ signal }: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new AskError('aborted', 'Stopped.')));
    }));
    renderPanel();
    fireEvent.change(screen.getByLabelText('Your question'), { target: { value: 'Slow one' } });
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Ask' })).toBeEnabled());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('ignores an empty question and caps a very long one', async () => {
    engine.askQuestion.mockResolvedValue(answer());
    renderPanel();
    expect(screen.getByRole('button', { name: 'Ask' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Your question'), { target: { value: 'x'.repeat(5_000) } });
    expect((screen.getByLabelText('Your question') as HTMLTextAreaElement).maxLength).toBe(1_000);
  });
});

describe('Ask panel: rendering model text safely', () => {
  it('shows markup from the model as text and never creates links or elements from it', () => {
    const blocks = parseAnswerBlocks([{ type: 'text', text: '<img src=x onerror=alert(1)> [click](https://evil.example) <script>1</script>' }]);
    const json = JSON.stringify(blocks);
    expect(json).toContain('<img src=x onerror=alert(1)>');
    expect(blocks.every((block) => block.type === 'p')).toBe(true);
  });
});

describe('suggestQuestions', () => {
  it('builds starters from real records, and offers none for an empty org', () => {
    expect(suggestQuestions(demoInventory)).toEqual([
      'Give me an overview of this org',
      'What looks broken, stale or unused?',
      'How is Enrich Order Items built?',
      expect.stringMatching(/^Where does .+ come from\?$/),
    ]);
    // An org with objects but no transforms, insights or segments still gets the two general questions.
    expect(suggestQuestions({ ...demoInventory, dataTransforms: [], calculatedInsights: [], segments: [], dmos: [] })).toEqual([
      'Give me an overview of this org',
      'What looks broken, stale or unused?',
    ]);
    expect(suggestQuestions({ ...demoInventory, dlos: [], dataStreams: [], dataTransforms: [], calculatedInsights: [], segments: [], dmos: [] })).toEqual([]);
  });
});
