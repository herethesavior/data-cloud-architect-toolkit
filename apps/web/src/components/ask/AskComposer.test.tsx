// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { modelChoices, modelLabel, switchModel } from '../../lib/ask/models.ts';
import { effectiveLimits } from '../../lib/ask/settings.ts';
import { DEFAULT_ASK_SETTINGS } from '../../lib/ask/types.ts';
import type { AskSettings } from '../../lib/ask/types.ts';
import { AskComposer } from './AskComposer.tsx';

afterEach(cleanup);

function setup(overrides: Partial<AskSettings> = {}, props: Partial<Parameters<typeof AskComposer>[0]> = {}) {
  const update = vi.fn();
  const onSubmit = vi.fn();
  const onConnect = vi.fn();
  const onStop = vi.fn();
  render(
    <AskComposer
      question="How is it built?"
      maxLength={1000}
      onChange={vi.fn()}
      onSubmit={onSubmit}
      onStop={onStop}
      running={false}
      settings={{ ...DEFAULT_ASK_SETTINGS, ...overrides }}
      update={update}
      ready
      onConnect={onConnect}
      placeholder="Ask anything about this org"
      {...props}
    />,
  );
  return { update, onSubmit, onConnect, onStop };
}

describe('AskComposer', () => {
  it('shows the model and depth like a chat app, and switches the model from a list', () => {
    const { update } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Model: Claude Haiku' }));
    const list = screen.getByRole('listbox', { name: 'Model' });
    expect(within(list).getAllByRole('option').map((option) => option.textContent)).toEqual([
      expect.stringContaining('Claude Haiku'), expect.stringContaining('Claude Sonnet'), expect.stringContaining('Claude Opus'),
    ]);
    expect(within(list).getByRole('option', { name: /Claude Haiku/ })).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(within(list).getByRole('option', { name: /Claude Sonnet/ }));
    expect(update).toHaveBeenCalledWith({ model: 'claude-sonnet-5-5', recentModels: ['claude-haiku-5-5'] });
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });

  it('sets how deep an answer goes, in plain words', () => {
    const { update } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Depth: Balanced' }));
    expect(within(screen.getByRole('listbox', { name: 'Depth' })).getAllByRole('option').map((option) => option.textContent)).toEqual([
      expect.stringContaining('Quick'), expect.stringContaining('Balanced'), expect.stringContaining('Thorough'),
    ]);
    fireEvent.click(screen.getByRole('option', { name: /Thorough/ }));
    expect(update).toHaveBeenCalledWith({ effort: 'high' });
  });

  it('lets a model that is not listed be typed in', () => {
    const { update } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Model: Claude Haiku' }));
    fireEvent.change(screen.getByLabelText('Use another model'), { target: { value: '  claude-custom-1  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Use' }));
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ model: 'claude-custom-1' }));
  });

  it('opens with the keyboard, moves with the arrows, and closes with Escape', () => {
    setup();
    const trigger = screen.getByRole('button', { name: 'Depth: Balanced' });
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const options = screen.getAllByRole('option');
    // Opens on the current choice (Balanced), and the arrows move from there.
    expect(options[1]).toHaveFocus();
    fireEvent.keyDown(options[1]!, { key: 'ArrowDown' });
    expect(options[2]).toHaveFocus();
    fireEvent.keyDown(options[2]!, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('sends on Enter, adds a line on Shift+Enter, and never sends an empty question', () => {
    const { onSubmit } = setup();
    const box = screen.getByLabelText('Your question');
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onSubmit).toHaveBeenCalledTimes(1);

    cleanup();
    setup({}, { question: '   ' });
    expect(screen.getByRole('button', { name: 'Ask' })).toBeDisabled();
  });

  it('offers to connect a model instead of the pickers until one is connected', () => {
    const { onConnect } = setup({}, { ready: false });
    expect(screen.queryByRole('button', { name: /^Model:/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Connect a model' }));
    expect(onConnect).toHaveBeenCalled();
  });

  it('turns the send button into Stop while an answer is being written', () => {
    const { onStop } = setup({}, { running: true });
    expect(screen.queryByRole('button', { name: 'Ask' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(onStop).toHaveBeenCalled();
  });
});

describe('model choices', () => {
  it('names Claude models plainly and shows any other model as typed', () => {
    expect(modelLabel('claude-opus-5-5')).toBe('Claude Opus');
    expect(modelLabel('gpt-4.1-mini')).toBe('gpt-4.1-mini');
    expect(modelLabel('')).toBe('Choose a model');
  });

  it('keeps a custom Claude model in the list, and lists recent models for other providers', () => {
    expect(modelChoices({ provider: 'anthropic', model: 'claude-x', recentModels: [] })[0]).toMatchObject({ id: 'claude-x', description: 'Custom model' });
    expect(modelChoices({ provider: 'openai-compatible', model: 'b', recentModels: ['a', 'b', 'c'] }).map((choice) => choice.id)).toEqual(['b', 'a', 'c']);
  });

  it('remembers the previous model when switching, without duplicates, up to five', () => {
    expect(switchModel({ model: 'a', recentModels: ['b', 'c'] }, 'c')).toEqual({ model: 'c', recentModels: ['a', 'b'] });
    const many = switchModel({ model: 'm0', recentModels: ['m1', 'm2', 'm3', 'm4', 'm5'] }, 'new');
    expect(many.recentModels).toHaveLength(5);
    expect(switchModel({ model: 'a', recentModels: [] }, '   ')).toEqual({ model: 'a', recentModels: [] });
  });
});

describe('depth sets the limits for one question', () => {
  it('scales lookups and answer length with the depth, never above the ceilings in Settings', () => {
    expect(effectiveLimits({ effort: 'low', maxToolRounds: 8, maxOutputTokens: 4_000 })).toEqual({ toolRounds: 5, outputTokens: 1_500 });
    expect(effectiveLimits({ effort: 'high', maxToolRounds: 8, maxOutputTokens: 4_000 })).toEqual({ toolRounds: 8, outputTokens: 4_000 });
    expect(effectiveLimits({ effort: 'high', maxToolRounds: 3, maxOutputTokens: 800 })).toEqual({ toolRounds: 3, outputTokens: 800 });
  });
});
