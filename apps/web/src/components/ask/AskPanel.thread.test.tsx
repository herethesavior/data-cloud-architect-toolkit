// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { demoInventory, demoOrgs } from '@dcat/test-fixtures';
import { keyStore } from '../../lib/ask/keyStore.ts';
import type { AskResult } from '../../lib/ask/orchestrator.ts';
import { resetAskSettingsCache, saveAskSettings } from '../../lib/ask/settings.ts';
import { AskError, DEFAULT_ASK_SETTINGS, EMPTY_USAGE } from '../../lib/ask/types.ts';
import { resetSessionUsage } from '../../lib/ask/usage.ts';
import { createWorkspaceContext } from '../../lib/workspace.ts';
import { AnswerView } from './AnswerView.tsx';
import { AskPanel } from './AskPanel.tsx';

const engine = vi.hoisted(() => ({ askQuestion: vi.fn() }));
const download = vi.hoisted(() => ({ downloadText: vi.fn() }));
vi.mock('../../lib/ask/engine.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/ask/engine.ts')>()),
  askQuestion: engine.askQuestion,
}));
vi.mock('../../lib/hosted.ts', () => ({ isHosted: () => false }));
vi.mock('../../lib/ask/skills/download.ts', () => download);

const context = createWorkspaceContext('live', { ...demoOrgs[0]!, alias: 'prod-org', orgId: '00DXX0000001PROD' })!;

function answer(text: string, overrides: Partial<AskResult> = {}): AskResult {
  return {
    question: 'q',
    answer: text,
    report: { segments: [{ type: 'text', text }], verified: 0, rejected: [] },
    timeline: [],
    trace: [],
    usage: { ...EMPTY_USAGE },
    calls: 1,
    stoppedBy: null,
    grounded: true,
    caveats: [],
    snapshot: { generatedAt: demoInventory.generatedAt, phase: 'complete', doneFamilies: 14, totalFamilies: 14, liveCount: 0 },
    ...overrides,
  };
}

const evidence = (ref: string) => [{ id: 'a', name: 'explain_transform', input: {}, summary: 'Explained', isError: false, evidence: [ref] }];

function renderPanel(onNavigate = vi.fn()) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AskPanel context={context} inventory={demoInventory} onNavigate={onNavigate} />
    </QueryClientProvider>,
  );
  return { onNavigate };
}

function ask(text: string) {
  fireEvent.change(screen.getByLabelText('Your question'), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
}

beforeEach(async () => {
  localStorage.clear();
  resetAskSettingsCache();
  resetSessionUsage();
  engine.askQuestion.mockReset();
  download.downloadText.mockReset();
  saveAskSettings({ ...DEFAULT_ASK_SETTINGS, enabled: true, consented: true, keyScope: 'anthropic|api.anthropic.com' });
  await keyStore.set('sk-test-0123456789abcdefghij', false);
});
afterEach(async () => {
  cleanup();
  await keyStore.forget();
});

describe('a conversation', () => {
  it('keeps earlier answers on screen, newest first and open, the rest folded under their questions', async () => {
    engine.askQuestion
      .mockResolvedValueOnce(answer('First answer.'))
      .mockResolvedValueOnce(answer('Second answer.'));
    renderPanel();
    ask('First question');
    await screen.findByText('First answer.');
    ask('Second question');
    await screen.findByText('Second answer.');

    const latest = screen.getByRole('region', { name: 'Answer' });
    expect(within(latest).getByText('Second answer.')).toBeInTheDocument();
    const earlier = screen.getByRole('region', { name: 'Earlier in this conversation' });
    expect(within(earlier).getByText('First question')).toBeInTheDocument();
    expect(within(earlier).getByRole('region', { name: 'Earlier answer' })).toHaveTextContent('First answer.');
    // The model gets the earlier turn as context.
    expect((engine.askQuestion.mock.calls[1]![0] as { prior: unknown[] }).prior).toEqual([{ question: 'First question', answer: 'First answer.' }]);
  });

  it('moves the newest answer under "Earlier" while the next question runs, and keeps at most four', async () => {
    let finish: (value: AskResult) => void = () => undefined;
    engine.askQuestion.mockResolvedValueOnce(answer('One.')).mockResolvedValueOnce(answer('Two.')).mockResolvedValueOnce(answer('Three.')).mockResolvedValueOnce(answer('Four.'));
    renderPanel();
    for (const [index, name] of ['One', 'Two', 'Three', 'Four'].entries()) {
      ask(`${name} question`);
      await screen.findByText(`${name}.`);
      expect(engine.askQuestion).toHaveBeenCalledTimes(index + 1);
    }
    engine.askQuestion.mockImplementationOnce(() => new Promise<AskResult>((resolve) => { finish = resolve; }));
    ask('Five question');
    await screen.findByRole('button', { name: 'Stop' });
    expect(screen.queryByRole('region', { name: 'Answer' })).not.toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Earlier in this conversation' })).getAllByRole('region', { name: 'Earlier answer' })).toHaveLength(4);
    finish(answer('Five.'));
    await screen.findByText('Five.');
    // Four on screen: the oldest dropped off.
    expect(screen.queryByText('One question')).not.toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Earlier in this conversation' })).getAllByRole('region', { name: 'Earlier answer' })).toHaveLength(3);
  });

  it('starts over on "New conversation": answers and context are gone, and a running question is stopped', async () => {
    engine.askQuestion.mockResolvedValueOnce(answer('First answer.'));
    renderPanel();
    expect(screen.queryByRole('button', { name: 'New conversation' })).not.toBeInTheDocument();
    ask('First question');
    await screen.findByText('First answer.');
    fireEvent.click(screen.getByRole('button', { name: 'New conversation' }));
    expect(screen.queryByText('First answer.')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'New conversation' })).not.toBeInTheDocument();
    engine.askQuestion.mockResolvedValueOnce(answer('Fresh.'));
    ask('Another');
    await screen.findByText('Fresh.');
    expect((engine.askQuestion.mock.calls[1]![0] as { prior: unknown[] }).prior).toEqual([]);

    let signal: AbortSignal | undefined;
    engine.askQuestion.mockImplementationOnce(({ signal: given }: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
      signal = given;
      given.addEventListener('abort', () => reject(new AskError('aborted', 'Stopped.')));
    }));
    ask('Slow one');
    await screen.findByRole('button', { name: 'Stop' });
    fireEvent.click(screen.getByRole('button', { name: 'New conversation' }));
    expect(signal?.aborted).toBe(true);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Ask' })).toBeInTheDocument());
    expect(screen.queryByText('Fresh.')).not.toBeInTheDocument();
  });

  it('keeps earlier answers when a later question fails', async () => {
    engine.askQuestion.mockResolvedValueOnce(answer('First answer.')).mockRejectedValueOnce(new AskError('provider', 'The provider had a problem.'));
    renderPanel();
    ask('First question');
    await screen.findByText('First answer.');
    ask('Second question');
    await screen.findByRole('alert');
    expect(screen.getByRole('region', { name: 'Earlier answer' })).toHaveTextContent('First answer.');
  });
});

describe('trying again after a failure', () => {
  it.each([['rate-limit'], ['network'], ['provider']] as const)('offers "Try again" for a %s failure, and asks the same question', async (code) => {
    engine.askQuestion.mockRejectedValueOnce(new AskError(code, 'It failed for now.')).mockResolvedValueOnce(answer('It worked.'));
    renderPanel();
    ask('How is it?');
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await screen.findByText('It worked.');
    expect(engine.askQuestion).toHaveBeenCalledTimes(2);
    expect((engine.askQuestion.mock.calls[1]![0] as { question: string }).question).toBe('How is it?');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('offers a new conversation when the context is too long', async () => {
    engine.askQuestion.mockResolvedValueOnce(answer('First answer.')).mockRejectedValueOnce(new AskError('context', 'Too much context.'));
    renderPanel();
    ask('First question');
    await screen.findByText('First answer.');
    ask('Second question');
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    fireEvent.click(within(alert).getByRole('button', { name: 'Start a new conversation' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText('First answer.')).not.toBeInTheDocument();
  });

  it('points to Settings when the session budget is reached', async () => {
    engine.askQuestion.mockRejectedValueOnce(new AskError('budget', 'This session has reached the token budget you set.'));
    const { onNavigate } = renderPanel();
    ask('Another');
    fireEvent.click(await screen.findByRole('button', { name: 'Open Settings' }));
    expect(onNavigate).toHaveBeenCalledWith('settings');
  });

  it('offers no retry for a problem a second try cannot fix', async () => {
    engine.askQuestion.mockRejectedValueOnce(new AskError('auth', 'The provider did not accept the API key.'));
    renderPanel();
    ask('How is it?');
    await screen.findByRole('alert');
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
  });
});

describe('next questions and sharing', () => {
  const grounded = (text: string) => answer(text, {
    question: 'How is Enrich Order Items built?',
    trace: evidence('transform:Enrich_Order_Items__dtm'),
    report: { segments: [{ type: 'text', text }], verified: 0, rejected: [] },
  });

  it('suggests next questions from what the answer looked at, and asks one with a click', async () => {
    engine.askQuestion.mockResolvedValueOnce(grounded('It keeps completed orders.')).mockResolvedValueOnce(answer('It produces these.'));
    renderPanel();
    ask('How is Enrich Order Items built?');
    const group = await screen.findByRole('group', { name: 'Next questions' });
    expect(within(group).getAllByRole('button').map((button) => button.textContent)).toEqual([
      'Which fields does Enrich Order Items produce?',
      'What depends on Enrich Order Items?',
    ]);
    fireEvent.click(within(group).getByRole('button', { name: 'Which fields does Enrich Order Items produce?' }));
    await screen.findByText('It produces these.');
    expect((engine.askQuestion.mock.calls[1]![0] as { question: string }).question).toBe('Which fields does Enrich Order Items produce?');
    // The one just asked is not offered again, and nothing is offered for an answer that looked at nothing.
    expect(screen.queryByRole('group', { name: 'Next questions' })).not.toBeInTheDocument();
  });

  it('copies and downloads the answer as a Markdown note', async () => {
    engine.askQuestion.mockResolvedValueOnce(grounded('It keeps completed orders.'));
    renderPanel();
    ask('How is Enrich Order Items built?');
    await screen.findByText('It keeps completed orders.');
    expect(screen.getByRole('button', { name: 'Copy answer' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy as Markdown' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Download .md' }));
    expect(download.downloadText).toHaveBeenCalledWith('dcat-answer-how-is-enrich-order-items-built.md', expect.stringContaining('# How is Enrich Order Items built?'));
    expect(download.downloadText.mock.calls[0]![1]).toContain('It keeps completed orders.');
  });
});

describe('a record read live in an answer', () => {
  const blocks = [{ type: 'p' as const, inline: [{ type: 'live' as const, label: 'Individual', ref: { kind: 'dmo' as const, apiName: 'Individual__dlm' } }] }];

  it('shows as a chip marked "live" that has no page yet', () => {
    render(<AnswerView blocks={blocks} resolveLive={() => null} />);
    const chip = screen.getByText('Individual').closest('span')!;
    expect(chip).toHaveTextContent('live');
    expect(chip).toHaveAttribute('title', expect.stringContaining('opens here once the inventory has loaded it'));
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('becomes a link to the page once the inventory has loaded that record', () => {
    const onOpen = vi.fn();
    render(<AnswerView blocks={blocks} resolveLive={() => ({ kind: 'dmo', apiName: 'Individual__dlm' })} onOpen={onOpen} />);
    const link = screen.getByRole('link', { name: /Individual/ });
    expect(link).toHaveTextContent('live');
    fireEvent.click(link);
    expect(onOpen).toHaveBeenCalledWith({ kind: 'dmo', apiName: 'Individual__dlm' });
  });
});
