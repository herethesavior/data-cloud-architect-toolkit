import { createContext, useContext } from 'react';
import type { ReactNode } from 'react';
import type { ResourceFamily } from '@dcat/core';
import type { RefreshScope } from './refreshScope.ts';
import type { WorkspaceContext } from './workspace.ts';
import type { ErrorRecovery } from './userError.ts';

export type OrgListState =
  | { status: 'checking' }
  | { status: 'error'; message: string; hint?: string; recovery?: ErrorRecovery; retry: () => void }
  | { status: 'idle' };

export interface InventoryActions {
  context: WorkspaceContext | null;
  mode: 'demo' | 'live';
  orgList: OrgListState;
  onGoToOrgs: () => void;
  onToggleMode: () => void;
  isTogglingMode: boolean;
  /** Refreshes the current page's inventory scope. */
  refreshInventory: () => void;
  /** What the page-level refresh button will actually update. Defaults to full. */
  refreshScope?: RefreshScope;
  /** Starts a fresh session after a terminal delivery failure. */
  continueInventory?: () => void;
  cancelRefresh: () => void;
  isRefreshingInventory: boolean;
  refreshError: string;
  /** Mutation submission timestamp: distinguishes a retry with the same message. */
  refreshAttempt?: number;
  /**
   * Reload specific families and wait until it settles. The Ask assistant's confirmation button uses this;
   * it is only ever called from a click, never by the model.
   */
  refreshFamilies?: (families: readonly ResourceFamily[]) => Promise<void>;
  resumeDiscovery?: (family?: ResourceFamily) => void;
  isResumingDiscovery?: boolean;
  resumeError?: string;
  resumeAttempt?: number;
}

const InventoryActionsContext = createContext<InventoryActions | null>(null);

/** Shared actions so every inventory view can offer the same recovery path. */
export function InventoryActionsProvider({ value, children }: { value: InventoryActions; children: ReactNode }) {
  return <InventoryActionsContext.Provider value={value}>{children}</InventoryActionsContext.Provider>;
}

export function useInventoryActions(): InventoryActions | null {
  return useContext(InventoryActionsContext);
}
