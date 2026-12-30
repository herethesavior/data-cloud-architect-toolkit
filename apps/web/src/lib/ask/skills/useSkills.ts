import { useEffect, useSyncExternalStore } from 'react';
import { skillStore } from './store.ts';
import type { SkillEntry } from './types.ts';

const subscribe = (listener: () => void) => skillStore.subscribe(listener);
const snapshot = () => skillStore.entries();
const saveFailed = () => skillStore.saveFailed();

/** The skills the app knows about, kept in step with storage (and with other tabs when this one is shown again). */
export function useSkills(): { skills: SkillEntry[]; saveFailed: boolean } {
  const skills = useSyncExternalStore(subscribe, snapshot, snapshot);
  const failed = useSyncExternalStore(subscribe, saveFailed, saveFailed);
  useEffect(() => {
    void skillStore.load();
    // Another tab may have added or removed a skill while this one was hidden.
    const reload = () => {
      if (document.visibilityState === 'visible') void skillStore.load(true);
    };
    document.addEventListener('visibilitychange', reload);
    return () => document.removeEventListener('visibilitychange', reload);
  }, []);
  return { skills, saveFailed: failed };
}
