// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { demoInventory, demoOrgs } from '@dcat/test-fixtures';
import { InventoryActionsProvider } from '../../lib/inventoryActions.tsx';
import type { InventoryActions } from '../../lib/inventoryActions.tsx';
import { keyStore } from '../../lib/ask/keyStore.ts';
import type { AskResult } from '../../lib/ask/orchestrator.ts';
import { planRefresh } from '../../lib/ask/refreshPlan.ts';
import { resetAskSettingsCache, saveAskSettings } from '../../lib/ask/settings.ts';
import { DEFAULT_ASK_SETTINGS, EMPTY_USAGE } from '../../lib/ask/types.ts';
import { resetSessionUsage } from '../../lib/ask/usage.ts';
import { createWorkspaceContext } from '../../lib/workspace.ts';
import { AskPanel, suggestQuestions } from './AskPanel.tsx';

const engine = vi.hoisted(() => ({ askQuestion: vi.fn() }));
vi.mock('../../lib/ask/engine.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/ask/engine.ts')>()),
  askQuestion: engine.askQuestion,
}));
vi.mock('../../lib/hosted.ts', () => ({ isHosted: () => false }));

const live = createWorkspaceContext('live', { ...demoOrgs[0]!, alias: 'prod-org', orgId: '00DXX0000001PROD' })!;
const demo = createWorkspaceContext('demo', demoOrgs[0]!)!;

function actionsWith(overrides: Partial<InventoryActions> = {}): InventoryActions {
  return {
    context: live,
    mode: 'live',
    orgList: { status: 'idle' },
    onGoToOrgs: vi.fn(),
    onToggleMode: vi.fn(),
    isTogglingMode: false,
    refreshInventory: vi.fn(),
    cancelRefresh: vi.fn(),
    isRefreshingInventory: false,
    refreshError: '',
    refreshFamilies: vi.fn(async () => undefined),
    ...overrides,
  };
}

function renderPanel(context = live, actions: InventoryActions | null = actionsWith()) {
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <InventoryActionsProvider value={actions as InventoryActions}>
        <AskPanel context={context} inventory={demoInventory} onNavigate={vi.fn()} />
      </InventoryActionsProvider>
    </QueryClientProvider>,
  );
  return { ...view, actions };
}

function type(text: string) {
  fireEvent.change(screen.getByLabelText('Your question'), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
}

beforeEach(() => {
  localStorage.clear();
  resetAskSettingsCache();
  resetSessionUsage();
  engine.askQuestion.mockReset();
});
afterEach(async () => {
  cleanup();
  await keyStore.forget();
});

describe('typing a refresh command', () => {
  it('shows what will reload and waits for the click: no model call, nothing run', () => {
    const { actions } = renderPanel();
    type('refresh DMOs');
    const card = screen.getByRole('region', { name: 'Refresh offer' });
    expect(card).toHaveTextContent('Refresh DMOs?');
    expect(card).toHaveTextContent('and mappings with them so they stay in step');
    expect(card).toHaveTextContent('nothing in Salesforce is changed');
    expect(engine.askQuestion).not.toHaveBeenCalled();
    expect(actions!.refreshFamilies).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Your question')).toHaveValue('');
  });

  it('works before a model is connected: it is an instruction to DCAT, not a question for a model', () => {
    renderPanel();
    expect(screen.getByText('Not connected')).toBeInTheDocument();
    type('refresh the data streams');
    expect(screen.getByRole('region', { name: 'Refresh offer' })).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: 'Connect a model' })).not.toBeInTheDocument();
  });

  it('runs only on the click, with exactly the families it listed, and reports when it is done', async () => {
    let finish: () => void = () => undefined;
    const refreshFamilies = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    renderPanel(live, actionsWith({ refreshFamilies }));
    type('refresh DMOs');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh now' }));
    expect(refreshFamilies).toHaveBeenCalledWith(['mappings', 'dmos']);
    expect(screen.getByRole('region', { name: 'Refresh offer' })).toHaveTextContent('Refreshing DMOs…');
    finish();
    await waitFor(() => expect(screen.getByRole('region', { name: 'Refresh offer' })).toHaveTextContent('Refreshed DMOs'));
    expect(screen.getByRole('status')).toHaveTextContent('Ask your question again to use it');
  });

  it('can be stopped while it runs, declined, and retried after a failure', async () => {
    const cancelRefresh = vi.fn();
    const refreshFamilies = vi.fn(async () => { throw new Error('The connector stopped.'); });
    renderPanel(live, actionsWith({ refreshFamilies, cancelRefresh }));
    type('reload mappings');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh now' }));
    await screen.findByText('The connector stopped.');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(screen.queryByRole('region', { name: 'Refresh offer' })).not.toBeInTheDocument();

    const slow = vi.fn(() => new Promise<void>(() => undefined));
    cleanup();
    renderPanel(live, actionsWith({ refreshFamilies: slow, cancelRefresh }));
    type('refresh segments');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh now' }));
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(cancelRefresh).toHaveBeenCalledTimes(1);
  });

  it('says there is nothing to refresh in demo mode, and offers no button', () => {
    renderPanel(demo, actionsWith({ mode: 'demo', context: demo }));
    type('refresh dmos');
    expect(screen.queryByRole('region', { name: 'Refresh offer' })).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Demo mode uses fixed sample data');
    expect(engine.askQuestion).not.toHaveBeenCalled();
  });

  it('leaves a question that merely mentions refreshing to the model', async () => {
    saveAskSettings({ ...DEFAULT_ASK_SETTINGS, enabled: true, consented: true, keyScope: 'anthropic|api.anthropic.com' });
    await keyStore.set('sk-test-0123456789abcdefghij', false);
    engine.askQuestion.mockResolvedValue({
      question: 'q', answer: 'a', report: { segments: [{ type: 'text', text: 'Because the source was down.' }], verified: 0, rejected: [] },
      timeline: [], trace: [], usage: { ...EMPTY_USAGE }, calls: 1, stoppedBy: null, grounded: true, caveats: [],
      snapshot: { generatedAt: demoInventory.generatedAt, phase: 'complete', doneFamilies: 14, totalFamilies: 14, liveCount: 0 },
    } satisfies AskResult);
    renderPanel();
    type('why did the DMO refresh fail?');
    await screen.findByRole('region', { name: 'Answer' });
    expect(engine.askQuestion).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('region', { name: 'Refresh offer' })).not.toBeInTheDocument();
  });
});

describe('a refresh the assistant offered', () => {
  async function answeredWithOffer(actions = actionsWith()) {
    saveAskSettings({ ...DEFAULT_ASK_SETTINGS, enabled: true, consented: true, keyScope: 'anthropic|api.anthropic.com' });
    await keyStore.set('sk-test-0123456789abcdefghij', false);
    engine.askQuestion.mockResolvedValue({
      question: 'Is the DMO list current?', answer: 'a',
      report: { segments: [{ type: 'text', text: 'It may be old. I have offered a refresh.' }], verified: 0, rejected: [] },
      timeline: [], trace: [], usage: { ...EMPTY_USAGE }, calls: 1, stoppedBy: null, grounded: true, caveats: [],
      proposal: planRefresh(['dmos'], 'The DMO list is three weeks old.')!,
      snapshot: { generatedAt: demoInventory.generatedAt, phase: 'complete', doneFamilies: 14, totalFamilies: 14, liveCount: 0 },
    } satisfies AskResult);
    renderPanel(live, actions);
    type('Is the DMO list current?');
    await screen.findByRole('region', { name: 'Refresh offer' });
    return actions;
  }

  it('is shown as a button with its reason, and nothing has run', async () => {
    const actions = await answeredWithOffer();
    expect(screen.getByRole('region', { name: 'Refresh offer' })).toHaveTextContent('The DMO list is three weeks old.');
    expect(actions.refreshFamilies).not.toHaveBeenCalled();
  });

  it('runs only when the person presses it', async () => {
    const actions = await answeredWithOffer();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh now' }));
    expect(actions.refreshFamilies).toHaveBeenCalledWith(['mappings', 'dmos']);
  });

  it('can be declined, and stays declined for that answer', async () => {
    const actions = await answeredWithOffer();
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(screen.queryByRole('region', { name: 'Refresh offer' })).not.toBeInTheDocument();
    expect(actions.refreshFamilies).not.toHaveBeenCalled();
  });
});

describe('the starter questions an inheritor needs', () => {
  it('lead with an overview and a health check, then questions about this org', () => {
    const suggestions = suggestQuestions(demoInventory);
    expect(suggestions.slice(0, 2)).toEqual(['Give me an overview of this org', 'What looks broken, stale or unused?']);
    expect(suggestions.length).toBeLessThanOrEqual(4);
    expect(suggestions.some((entry) => /Enrich Order Items/.test(entry))).toBe(true);
  });

  it('offers neither for an org with nothing in it', () => {
    const empty = { ...demoInventory, dlos: [], dmos: [], dataStreams: [], dataTransforms: [], calculatedInsights: [], segments: [] };
    expect(suggestQuestions(empty)).not.toContain('Give me an overview of this org');
  });
});
