import { useCallback, useSyncExternalStore } from 'react';
import { currentAskSettings, saveAskSettings, subscribeAskSettings } from './settings.ts';
import type { AskSettings } from './types.ts';

/** Assistant settings, shared by every component that shows or changes them. */
export function useAskSettings(): [AskSettings, (patch: Partial<AskSettings>) => void] {
  const settings = useSyncExternalStore(subscribeAskSettings, currentAskSettings, currentAskSettings);
  const update = useCallback((patch: Partial<AskSettings>) => {
    saveAskSettings({ ...currentAskSettings(), ...patch });
  }, []);
  return [settings, update];
}
