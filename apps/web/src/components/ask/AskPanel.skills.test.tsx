// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const idb = vi.hoisted(() => {
  const data = new Map<string, unknown>();
  return {
    data,
    createStore: vi.fn(() => 'skills-store'),
    entries: vi.fn(async () => [...data.entries()]),
    get: vi.fn(async (key: string) => data.get(key)),
    set: vi.fn(async (key: string, value: unknown) => { data.set(key, value); }),
    del: vi.fn(async (key: string) => { data.delete(key); }),
    clear: vi.fn(async () => { data.clear(); }),
  };
});
vi.mock('idb-keyval', () => idb);

import { demoInventory, demoOrgs } from '@dcat/test-fixtures';
import { keyStore } from '../../lib/ask/keyStore.ts';
import type { AskResult } from '../../lib/ask/orchestrator.ts';
import { resetAskSettingsCache, saveAskSettings } from '../../lib/ask/settings.ts';
import { prepareSkill } from '../../lib/ask/skills/importSkill.ts';
import { skillStore } from '../../lib/ask/skills/store.ts';
import { DEFAULT_ASK_SETTINGS, EMPTY_USAGE } from '../../lib/ask/types.ts';
import { resetSessionUsage } from '../../lib/ask/usage.ts';
import { createWorkspaceContext } from '../../lib/workspace.ts';
import { AskPanel } from './AskPanel.tsx';

const engine = vi.hoisted(() => ({ askQuestion: vi.fn() }));
vi.mock('../../lib/ask/engine.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/ask/engine.ts')>()),
  askQuestion: engine.askQuestion,
}));
vi.mock('../../lib/hosted.ts', () => ({ isHosted: () => false }));

const context = createWorkspaceContext('live', { ...demoOrgs[0]!, alias: 'prod-org', orgId: '00DXX0000001PROD' })!;

function answer(overrides: Partial<AskResult> = {}): AskResult {
  return {
    question: 'q',
    answer: 'Done.',
    report: { segments: [{ type: 'text', text: 'Done.' }], verified: 0, rejected: [] },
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

async function addSkill(name: string, options: { enable?: boolean } = {}) {
  const prepared = await prepareSkill([{ path: 'SKILL.md', text: `---\nname: ${name}\ndescription: Reviews ${name}. Use when asked about ${name}.\n---\n\nBe brief.\n` }]);
  await skillStore.add(prepared.record!, { enable: options.enable ?? true, approve: true });
}

function renderPanel() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <AskPanel context={context} inventory={demoInventory} onNavigate={vi.fn()} />
    </QueryClientProvider>,
  );
}

function ask(text: string) {
  fireEvent.change(screen.getByLabelText('Your question'), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: 'Ask' }));
}

beforeEach(async () => {
  localStorage.clear();
  idb.data.clear();
  await skillStore.clear();
  resetAskSettingsCache();
  resetSessionUsage();
  engine.askQuestion.mockReset();
  engine.askQuestion.mockResolvedValue(answer());
  saveAskSettings({ ...DEFAULT_ASK_SETTINGS, enabled: true, consented: true, keyScope: 'anthropic|api.anthropic.com' });
  await keyStore.set('sk-test-0123456789abcdefghij', false);
});
afterEach(async () => {
  cleanup();
  await keyStore.forget();
});

describe('skills in the Ask box', () => {
  it('shows no Skill picker when no skill is on', async () => {
    renderPanel();
    await screen.findByLabelText('Your question');
    expect(screen.queryByRole('button', { name: /^Skill:/ })).not.toBeInTheDocument();
  });

  it('offers the skills that are on, starting with Auto, and passes the choice to the engine', async () => {
    await addSkill('my-skill');
    await addSkill('turned-off', { enable: false });
    renderPanel();
    const picker = await screen.findByRole('button', { name: 'Skill: Auto' });
    fireEvent.click(picker);
    const list = screen.getByRole('listbox', { name: 'Skill' });
    expect(within(list).getAllByRole('option').map((option) => option.textContent)).toEqual([
      expect.stringContaining('Auto'), expect.stringContaining('my-skill'),
    ]);
    fireEvent.click(within(list).getByRole('option', { name: /my-skill/ }));
    expect(screen.getByRole('button', { name: 'Skill: my-skill' })).toBeInTheDocument();

    ask('How is it built?');
    await waitFor(() => expect(engine.askQuestion).toHaveBeenCalledTimes(1));
    expect(engine.askQuestion).toHaveBeenCalledWith(expect.objectContaining({ question: 'How is it built?', skillName: 'my-skill' }));
  });

  it('uses no skill unless one is chosen, and lets the assistant choose', async () => {
    await addSkill('my-skill');
    renderPanel();
    await screen.findByRole('button', { name: 'Skill: Auto' });
    ask('How is it built?');
    await waitFor(() => expect(engine.askQuestion).toHaveBeenCalled());
    expect(engine.askQuestion.mock.calls[0]![0].skillName).toBeUndefined();
  });

  it('runs "/skill-name question" with that skill for one question only', async () => {
    await addSkill('my-skill');
    renderPanel();
    await screen.findByRole('button', { name: 'Skill: Auto' });
    ask('/my-skill What changed?');
    await waitFor(() => expect(engine.askQuestion).toHaveBeenCalledTimes(1));
    expect(engine.askQuestion).toHaveBeenCalledWith(expect.objectContaining({ question: 'What changed?', skillName: 'my-skill' }));
    // The picker was not changed by typing the command.
    expect(screen.getByRole('button', { name: 'Skill: Auto' })).toBeInTheDocument();
  });

  it('selects the skill for the next questions when only "/skill-name" is typed', async () => {
    await addSkill('my-skill');
    renderPanel();
    await screen.findByRole('button', { name: 'Skill: Auto' });
    ask('/my-skill');
    expect(await screen.findByRole('button', { name: 'Skill: my-skill' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('The skill "my-skill" is selected');
    expect(engine.askQuestion).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Your question')).toHaveValue('');
  });

  it('treats a slash that is not a skill that is on as an ordinary question', async () => {
    await addSkill('my-skill');
    await addSkill('turned-off', { enable: false });
    renderPanel();
    await screen.findByRole('button', { name: 'Skill: Auto' });
    ask('/turned-off what now?');
    await waitFor(() => expect(engine.askQuestion).toHaveBeenCalled());
    expect(engine.askQuestion).toHaveBeenCalledWith(expect.objectContaining({ question: '/turned-off what now?' }));
    expect(engine.askQuestion.mock.calls[0]![0].skillName).toBeUndefined();
  });

  it('says which skill guided an answer, and who wrote it', async () => {
    await addSkill('my-skill');
    engine.askQuestion.mockResolvedValue(answer({
      skillsUsed: [{ name: 'my-skill', source: 'imported', sha256: 'abc', chosen: true }, { name: 'documenting-a-transform', source: 'builtin', sha256: 'def', chosen: false }],
      caveats: ['This answer followed your skill "my-skill". Skills shape how the assistant works and writes, not what your org contains.'],
    }));
    renderPanel();
    await screen.findByRole('button', { name: 'Skill: Auto' });
    ask('Explain it');
    const note = await screen.findByTestId('ask-skills-used');
    expect(note).toHaveTextContent('Guided by my-skill (yours, you chose it), documenting-a-transform (built in).');
    expect(screen.getByRole('list', { name: 'Limits of this answer' })).toHaveTextContent('followed your skill "my-skill"');
  });

  it('stops using a skill the moment it is turned off', async () => {
    await addSkill('my-skill');
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Skill: Auto' }));
    fireEvent.click(within(screen.getByRole('listbox', { name: 'Skill' })).getByRole('option', { name: /my-skill/ }));
    await skillStore.setEnabled('my-skill', false);
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Skill:/ })).not.toBeInTheDocument());
    ask('Explain it');
    await waitFor(() => expect(engine.askQuestion).toHaveBeenCalled());
    expect(engine.askQuestion.mock.calls[0]![0].skillName).toBeUndefined();
  });
});
