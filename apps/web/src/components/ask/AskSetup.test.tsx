// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DEFAULT_ASK_SETTINGS } from '../../lib/ask/types.ts';
import type { AskSettings } from '../../lib/ask/types.ts';
import { AskSetup } from './AskSetup.tsx';

const connect = vi.hoisted(() => ({ connectProvider: vi.fn() }));
vi.mock('../../lib/ask/connect.ts', () => ({ connectProvider: connect.connectProvider }));

function renderSetup(settings: Partial<AskSettings>) {
  const onConnected = vi.fn();
  render(<AskSetup settings={{ ...DEFAULT_ASK_SETTINGS, ...settings }} update={vi.fn()} onConnected={onConnected} />);
  return { onConnected };
}

beforeEach(() => {
  connect.connectProvider.mockReset();
  connect.connectProvider.mockResolvedValue({ ok: true, message: 'Connected.', hint: null, usage: null });
});
afterEach(cleanup);

describe('reconnecting', () => {
  it('keeps the Claude model that was chosen, instead of quietly going back to the default', async () => {
    renderSetup({ provider: 'anthropic', model: 'claude-sonnet-5-5' });
    expect(screen.getByText(/Uses claude-sonnet-5-5\./)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-test-0123456789abcdefghij' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await waitFor(() => expect(connect.connectProvider).toHaveBeenCalled());
    expect(connect.connectProvider.mock.calls[0]![0].draft).toMatchObject({ provider: 'anthropic', model: 'claude-sonnet-5-5' });
  });

  it('keeps a gateway address saved for Claude', async () => {
    renderSetup({ provider: 'anthropic', model: DEFAULT_ASK_SETTINGS.model, baseUrl: 'https://gateway.example.com' });
    expect(screen.getByText(/Uses claude-haiku-5-5, the fastest and cheapest Claude/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-test-0123456789abcdefghij' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await waitFor(() => expect(connect.connectProvider).toHaveBeenCalled());
    expect(connect.connectProvider.mock.calls[0]![0].draft).toMatchObject({ provider: 'anthropic', baseUrl: 'https://gateway.example.com', model: DEFAULT_ASK_SETTINGS.model });
  });

  it('does not carry another provider\'s model name over to Claude', async () => {
    renderSetup({ provider: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1-mini' });
    expect(screen.getByRole('radio', { name: 'OpenAI' })).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByRole('radio', { name: 'Claude' }));
    expect(screen.getByText(/Uses claude-haiku-5-5/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-test-0123456789abcdefghij' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await waitFor(() => expect(connect.connectProvider).toHaveBeenCalled());
    expect(connect.connectProvider.mock.calls[0]![0].draft).toMatchObject({ provider: 'anthropic', baseUrl: '', model: DEFAULT_ASK_SETTINGS.model });
  });

  it('does not take a setup with no address yet for Claude', () => {
    renderSetup({ provider: 'openai-compatible', baseUrl: '', model: 'some-model' });
    expect(screen.getByRole('radio', { name: 'Other' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByLabelText('Model')).toHaveValue('some-model');
  });
});
