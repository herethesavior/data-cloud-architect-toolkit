// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { demoInventory } from '@dcat/test-fixtures';
import { buildQuestions, QuestionCards } from './QuestionCards.tsx';

afterEach(cleanup);

describe('QuestionCards', () => {
  it('phrases each entry point as a question a business user would ask', () => {
    render(<QuestionCards inventory={demoInventory} onOpen={vi.fn()} />);
    const list = screen.getByRole('list', { name: 'Questions DCAT can answer' });
    const titles = within(list).getAllByRole('link').map((link) => link.querySelector('span')?.textContent);
    expect(titles).toEqual([
      'Where does a field come from?',
      'How is this output built?',
      'What would break if I change something?',
      'How is a KPI or audience defined?',
      'How do the objects relate?',
    ]);
  });

  it('describes what this snapshot can actually answer, never more', () => {
    const questions = buildQuestions(demoInventory);
    const origin = questions.find((question) => question.id === 'field-origin')!;
    expect(origin.stat).toMatch(/^\d[\d,]* field-level links? to follow$/);
    expect(questions.find((question) => question.id === 'output-built')!.stat).toBe('1 transform explained step by step');
    expect(questions.find((question) => question.id === 'definitions')!.stat).toBe('1 KPI definition · 1 audience rule');

    const bare = buildQuestions({ ...demoInventory, dataTransforms: [], mappings: [], calculatedInsights: [], segments: [] });
    expect(bare.map((question) => question.stat)).toEqual([null, null, null, null, null]);
  });

  it('opens the answering view, passing a tab when the question has one', () => {
    const onOpen = vi.fn((event: { preventDefault: () => void }) => event.preventDefault());
    render(<QuestionCards inventory={demoInventory} onOpen={onOpen} />);

    fireEvent.click(screen.getByRole('link', { name: /Where does a field come from/ }));
    expect(onOpen).toHaveBeenLastCalledWith(expect.anything(), 'field-trace', undefined);

    const definitions = screen.getByRole('link', { name: /How is a KPI or audience defined/ });
    expect(definitions).toHaveAttribute('href', '/audiences?tab=insights');
    fireEvent.click(definitions);
    expect(onOpen).toHaveBeenLastCalledWith(expect.anything(), 'audiences', 'insights');
  });
});
