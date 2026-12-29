import { keyMatchesProvider, validateBaseUrl } from '../settings.ts';
import { AskError } from '../types.ts';
import type { AskSettings, LlmProvider } from '../types.ts';
import { createAnthropicProvider } from './anthropic.ts';
import { createOpenAiCompatibleProvider } from './openaiCompatible.ts';

const STRAY_KEY_MESSAGE = 'The saved key was entered for a different provider or address.';
const STRAY_KEY_HINT = 'Enter the key for this provider in Settings. DCAT will not send a key to a provider it was not saved for.';

/** Build the adapter the user chose. Throws an AskError with a fix, never a raw exception. */
export async function createProvider(settings: AskSettings, savedKey: string | null): Promise<LlmProvider> {
  // A key is sent only to the provider and address it was saved for. A key left over
  // from another provider must never reach a different host as a bearer token.
  const matches = keyMatchesProvider(settings);
  const apiKey = matches ? savedKey : null;
  const strayKey = Boolean(savedKey) && !matches;
  if (!settings.model.trim()) {
    throw new AskError('model', 'Enter the model name in Settings.', 'Your provider lists the exact model names it offers.');
  }
  if (settings.provider === 'anthropic') {
    if (!apiKey) throw new AskError('no-key', strayKey ? STRAY_KEY_MESSAGE : 'Add your API key in Settings to use the assistant.', strayKey ? STRAY_KEY_HINT : null);
    let baseUrl = '';
    if (settings.baseUrl) {
      const checked = validateBaseUrl(settings.baseUrl);
      if (!checked.ok) throw new AskError('provider', checked.reason);
      baseUrl = checked.url;
    }
    return createAnthropicProvider({ apiKey, model: settings.model, baseUrl });
  }

  const checked = validateBaseUrl(settings.baseUrl);
  if (!checked.ok) throw new AskError('provider', checked.reason);
  let local = false;
  try {
    local = ['localhost', '127.0.0.1', '[::1]'].includes(new URL(checked.url).hostname);
  } catch {
    local = false;
  }
  // A hosted provider always needs a key; a model on this computer often does not.
  if (!apiKey && !local) throw new AskError('no-key', strayKey ? STRAY_KEY_MESSAGE : 'Add your API key in Settings to use the assistant.', strayKey ? STRAY_KEY_HINT : null);
  return createOpenAiCompatibleProvider({ apiKey: apiKey ?? '', model: settings.model, baseUrl: checked.url });
}
