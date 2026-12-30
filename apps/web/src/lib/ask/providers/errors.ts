import { scrubSecrets } from '../keyStore.ts';
import { AskError } from '../types.ts';

function statusOf(error: unknown): number | null {
  if (typeof error !== 'object' || error === null) return null;
  const status = (error as { status?: unknown }).status;
  return typeof status === 'number' ? status : null;
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : '';
}

function nameOf(error: unknown): string {
  return typeof error === 'object' && error !== null ? String((error as { name?: unknown }).name ?? '') : '';
}

/** How long the provider asked us to wait, from its Retry-After header, when it gave a sensible number. */
function retryAfterSeconds(error: unknown): number | null {
  const headers = typeof error === 'object' && error !== null ? (error as { headers?: unknown }).headers : undefined;
  let value: unknown;
  if (headers && typeof (headers as { get?: unknown }).get === 'function') value = (headers as { get(name: string): unknown }).get('retry-after');
  else if (headers && typeof headers === 'object') value = (headers as Record<string, unknown>)['retry-after'];
  const seconds = typeof value === 'string' || typeof value === 'number' ? Number(value) : Number.NaN;
  return Number.isFinite(seconds) && seconds > 0 && seconds <= 3_600 ? Math.ceil(seconds) : null;
}

function describeWait(seconds: number): string {
  if (seconds < 90) return `${seconds} second${seconds === 1 ? '' : 's'}`;
  return `${Math.ceil(seconds / 60)} minutes`;
}

const CONTEXT_TOO_LONG = /prompt is too long|context.{0,20}(length|window)|maximum context|too many tokens|request too large|input is too long/i;

/**
 * Turn any provider or network failure into wording a user can act on. The
 * text is scrubbed of anything key-shaped first: provider error bodies
 * sometimes echo part of the credential.
 */
export function mapProviderError(error: unknown, apiKey: string | null, model: string): AskError {
  if (error instanceof AskError) return error;
  const status = statusOf(error);
  const raw = scrubSecrets(messageOf(error), apiKey).slice(0, 300);
  const name = nameOf(error);

  if (name === 'AbortError' || name === 'APIUserAbortError') {
    return new AskError('aborted', 'Stopped.');
  }
  if (status === 401 || status === 403) {
    return new AskError('auth', 'The provider did not accept the API key.', 'Check the key in Settings, and that it can use this model.');
  }
  if (status === 404) {
    return new AskError('model', `The provider does not recognise the model "${model}".`, 'Check the model name in Settings. Some providers list their exact model IDs in their console.');
  }
  if (status === 429) {
    const wait = retryAfterSeconds(error);
    return new AskError(
      'rate-limit',
      'The provider is rate limiting this key.',
      wait
        ? `The provider asks you to wait about ${describeWait(wait)}, then try again. You can also check the plan and limits on your provider account.`
        : 'Wait a minute and try again, or check the plan and limits on your provider account.',
    );
  }
  if (status === 413 || (status === 400 && CONTEXT_TOO_LONG.test(raw))) {
    return new AskError('context', 'The question needed more context than the model accepts.', 'Ask about one object or transform at a time, or choose a model with a larger context window.');
  }
  if (status !== null && status >= 500) {
    return new AskError('provider', `The provider had a problem (status ${status}).`, 'Try again shortly.');
  }
  if (status !== null) {
    return new AskError('provider', `The provider returned an error (status ${status}).${raw ? ` ${raw}` : ''}`, 'Check the model name and settings.');
  }
  if (name === 'APIConnectionError' || name === 'APIConnectionTimeoutError' || error instanceof TypeError || /fetch|network|connection/i.test(raw)) {
    return new AskError(
      'network',
      'Could not reach the provider.',
      'You may be offline or on a network that blocks it. If you use a self-hosted or company gateway, it must allow requests from this page (CORS). For a model on this computer, start its server with browser access enabled.',
    );
  }
  return new AskError('provider', raw || 'The provider returned an unexpected result.');
}
