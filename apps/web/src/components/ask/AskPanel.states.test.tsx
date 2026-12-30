// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { demoInventory, demoOrgs } from '@dcat/test-fixtures';
import type { InventorySnapshot } from '@dcat/core';
import { keyStore } from '../../lib/ask/keyStore.ts';
import type { AskResult } from '../../lib/ask/orchestrator.ts';
import { resetAskSettingsCache, saveAskSettings } from '../../lib/ask/settings.ts';
import { askInventoryState } from '../../lib/ask/snapshotState.ts';
import { loadingSnapshot } from '../../lib/ask/snapshotState.fixtures.ts';
import { DEFAULT_ASK_SETTINGS, EMPTY_USAGE } from '../../lib/ask/types.ts';
import { resetSessionUsage } from '../../lib/ask/usage.ts';
import { createWorkspaceContext } from '../../lib/workspace.ts';
import { AskPanel, askPlaceholder, describeAnswerSnapshot, describeAskState, suggestQuestions } from './AskPanel.tsx';

const engine = vi.hoisted(() => ({ askQuestion: vi.fn() }));
vi.mock('../../lib/ask/engine.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/ask/engine.ts')>()),
  askQuestion: engine.askQuestion,
}));
vi.mock('../../lib/hosted.ts', () => ({ isHosted: () => false }));

const context = createWorkspaceContext('live', { ...demoOrgs[0]!, alias: 'prod-org', orgId: '00DXX0000001PROD' })!;
const stateOf = (inventory: InventorySnapshot | null, hasContext = true) => askInventoryState(inventory, { hasContext });

function answer(overrides: Partial<AskResult> = {}): AskResult {
  return {
    question: 'Describe Individual__dlm',
    answer: 'raw',
    report: { segments: [{ type: 'text', text: 'It is the individual model.' }], verified: 0, rejected: [] },
    timeline: [],
    trace: [],
    usage: { ...EMPTY_USAGE, inputTokens: 900, outputTokens: 200 },
    calls: 1,
    stoppedBy: null,
    grounded: true,
    caveats: [],
    snapshot: { generatedAt: '2026-12-30T10:00:00.000Z', phase: 'loading', doneFamilies: 5, totalFamilies: 14, liveCount: 1 },
    ...overrides,
  };
}

function renderPanel(props: Partial<Parameters<typeof AskPanel>[0]> = {}) {
  const onNavigate = vi.fn();
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <AskPanel context={context} inventory={demoInventory} onNavigate={onNavigate} {...props} />
    </QueryClientProvider>,
  );
  return { onNavigate, ...view };
}

beforeEach(() => {
  localStorage.clear();
  resetAskSettingsCache();
  resetSessionUsage();
  engine.askQuestion.mockReset();
  saveAskSettings({ ...DEFAULT_ASK_SETTINGS, enabled: true, consented: true, keyScope: 'anthropic|api.anthropic.com' });
});
afterEach(async () => {
  cleanup();
  await keyStore.forget();
});

describe('Ask on Home: before and while the inventory loads', () => {
  it('is usable before the first batch arrives, and says what to do', () => {
    renderPanel({ inventory: null });
    const box = screen.getByLabelText('Your question');
    expect(box).toBeEnabled();
    expect(box).toHaveAttribute('placeholder', expect.stringContaining('exact API name'));
    expect(screen.getByTestId('ask-state-note')).toHaveTextContent('Loading the inventory');
    expect(within(screen.getByRole('group', { name: 'Example questions' })).getAllByRole('button').map((button) => button.textContent))
      .toEqual(['What has loaded so far?']);
  });

  it('asks with an empty stand-in snapshot and the state it had, not a made-up inventory', async () => {
    await keyStore.set('sk-test-0123456789abcdefghij', false);
    engine.askQuestion.mockResolvedValue(answer());
    renderPanel({ inventory: null });
    fireEvent.change(screen.getByLabelText('Your question'), { target: { value: 'Describe Individual__dlm' } });
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
    await screen.findByRole('region', { name: 'Answer' });
    const args = engine.askQuestion.mock.calls[0]![0];
    expect(args.inventory.generatedAt).toBe('');
    expect(args.inventory.dmos).toEqual([]);
    expect(args.state.phase).toBe('discovering');
  });

  it('shows how much has loaded, and builds its example from records that are already in', () => {
    const snapshot = loadingSnapshot(['dmos', 'mappings']);
    renderPanel({ inventory: snapshot });
    expect(screen.getByTestId('ask-state-note')).toHaveTextContent(/Still loading: \d+ of \d+ types of metadata are in/);
    const placeholder = screen.getByLabelText('Your question').getAttribute('placeholder')!;
    expect(placeholder).toMatch(/^Ask anything, for example: /);
    expect(within(screen.getByRole('group', { name: 'Example questions' })).getAllByRole('button').map((button) => button.textContent))
      .toContain('What has loaded so far?');
  });

  it('shows no note at all once everything is in', () => {
    renderPanel();
    expect(screen.queryByTestId('ask-state-note')).not.toBeInTheDocument();
  });

  it('notes what could not be read when loading finished with gaps', () => {
    const snapshot = loadingSnapshot(['segments']);
    snapshot.progress = { ...snapshot.progress!, state: 'partial' };
    snapshot.capabilities = [
      ...snapshot.capabilities.filter((capability) => capability.family !== 'activations'),
      { family: 'activations', status: 'forbidden', endpoint: '/ssot/activations', apiVersion: '65.0', message: 'No access', durationMs: 1, itemCount: 0 },
    ];
    renderPanel({ inventory: snapshot });
    expect(screen.getByTestId('ask-state-note')).toHaveTextContent(/Segments did not load in full\. This user cannot read Activations \(forbidden\)\. Answers may be incomplete\./);
  });
});

describe('Ask on Home: no org, no Data 360, and an inventory that failed', () => {
  it('points at connecting an org when none is chosen, with no question box', () => {
    const { onNavigate } = renderPanel({ context: null, inventory: null });
    expect(screen.queryByLabelText('Your question')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Connect an org' }));
    expect(onNavigate).toHaveBeenCalledWith('orgs');
  });

  it('explains that there is nothing to ask when Data 360 is switched off', () => {
    const off: InventorySnapshot = {
      ...demoInventory,
      dlos: [], dmos: [], mappings: [], dataStreams: [], dataTransforms: [], calculatedInsights: [], segments: [], progress: undefined,
      capabilities: demoInventory.capabilities.map((capability) => ({
        ...capability,
        status: 'unsupported' as const,
        message: 'FUNCTIONALITY_NOT_ENABLED: Data 360 is not enabled for this user or org.',
      })),
    };
    renderPanel({ inventory: off });
    expect(screen.queryByLabelText('Your question')).not.toBeInTheDocument();
    expect(screen.getByText(/Data 360 is not enabled for this org or user/)).toBeInTheDocument();
  });

  it('disables the box, with the reason, when the inventory failed before anything arrived', () => {
    renderPanel({ inventory: null, state: askInventoryState(null, { hasContext: true, error: 'The Salesforce CLI was not found.' }) });
    const box = screen.getByLabelText('Your question');
    expect(box).toBeDisabled();
    expect(box).toHaveAttribute('placeholder', 'The inventory could not be loaded yet');
    expect(screen.getByTestId('ask-state-note')).toHaveTextContent('The inventory did not load, so there is nothing to ask about yet.');
    expect(screen.getByRole('button', { name: 'Ask' })).toBeDisabled();
    expect(screen.queryByRole('group', { name: 'Example questions' })).not.toBeInTheDocument();
  });

  it('says an empty org has nothing to ask about yet, and offers no examples', () => {
    const empty: InventorySnapshot = {
      ...demoInventory,
      dlos: [], dmos: [], mappings: [], dataStreams: [], dataTransforms: [], calculatedInsights: [], segments: [], activations: [], relationships: [], progress: undefined,
    };
    renderPanel({ inventory: empty });
    expect(screen.getByTestId('ask-state-note')).toHaveTextContent('no Data 360 objects yet');
    expect(screen.getByLabelText('Your question')).toHaveAttribute('placeholder', "Ask anything about this org's data model");
    expect(screen.queryByRole('group', { name: 'Example questions' })).not.toBeInTheDocument();
  });
});

describe('Ask on Home: an answer given while loading', () => {
  async function answered(current: InventorySnapshot, whenAsked: Partial<AskResult['snapshot']> = {}) {
    await keyStore.set('sk-test-0123456789abcdefghij', false);
    const asked = loadingSnapshot(['dmos']);
    const seen = stateOf(asked);
    engine.askQuestion.mockResolvedValue(answer({
      snapshot: { generatedAt: asked.generatedAt, phase: 'loading', doneFamilies: seen.doneFamilies, totalFamilies: seen.totalFamilies, liveCount: 1, ...whenAsked },
    }));
    const view = renderPanel({ inventory: asked });
    fireEvent.change(screen.getByLabelText('Your question'), { target: { value: 'Describe Individual__dlm' } });
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
    await screen.findByRole('region', { name: 'Answer' });
    view.rerender(
      <QueryClientProvider client={new QueryClient()}>
        <AskPanel context={context} inventory={current} onNavigate={vi.fn()} />
      </QueryClientProvider>,
    );
  }

  it('says what the answer was based on, from the snapshot it read, not the one on screen now', async () => {
    await answered(loadingSnapshot(['dmos']), { doneFamilies: 5, totalFamilies: 14 });
    fireEvent.click(screen.getByText(/How this was found/));
    expect(screen.getByText(/Answered while the inventory was still loading \(5 of 14 types of metadata were in\)\. 1 record was read straight from your org\./)).toBeInTheDocument();
  });

  it('offers to ask again once more has loaded, and asks the same question', async () => {
    await answered(demoInventory);
    expect(screen.getByTestId('ask-moved-on')).toHaveTextContent('More of the inventory has loaded since this answer');
    fireEvent.click(screen.getByRole('button', { name: 'Ask again' }));
    expect(engine.askQuestion).toHaveBeenCalledTimes(2);
    expect(engine.askQuestion.mock.calls[1]![0].question).toBe('Describe Individual__dlm');
  });

  it('does not offer it while nothing new has loaded', async () => {
    await answered(loadingSnapshot(['dmos']));
    expect(screen.queryByTestId('ask-moved-on')).not.toBeInTheDocument();
  });
});

describe('the wording helpers', () => {
  it('builds the placeholder from the org, never a fixed example', () => {
    expect(askPlaceholder(stateOf(null, false), [])).toMatch(/Connect an org/);
    expect(askPlaceholder(stateOf(null), [])).toMatch(/exact API name/);
    expect(askPlaceholder(stateOf(demoInventory), ['How is Orders built?'])).toBe('Ask anything, for example: How is Orders built?');
    expect(askPlaceholder(stateOf(demoInventory), ['What has loaded so far?'])).toBe("Ask anything about this org's data model");
  });

  it('suggests nothing without records, and "what has loaded" when only that can be asked', () => {
    expect(suggestQuestions(null)).toEqual([]);
    expect(suggestQuestions(null, stateOf(null))).toEqual(['What has loaded so far?']);
    expect(suggestQuestions(null, stateOf(null, false))).toEqual([]);
    expect(suggestQuestions(demoInventory, stateOf(demoInventory))).toEqual(suggestQuestions(demoInventory));
  });

  it('describes loading, and describes nothing for a complete snapshot', () => {
    expect(describeAskState(stateOf(demoInventory))).toBeNull();
    expect(describeAskState(stateOf(loadingSnapshot(['dmos'])))).toMatchObject({ tone: 'info' });
    expect(describeAnswerSnapshot({ generatedAt: '2026-12-30T10:00:00.000Z', phase: 'complete', doneFamilies: 14, totalFamilies: 14, liveCount: 0 })).toMatch(/^Snapshot generated /);
  });
});
