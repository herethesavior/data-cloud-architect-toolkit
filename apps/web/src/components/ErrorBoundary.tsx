import { Component, type ReactNode } from 'react';
import { clearPersistedCache } from '../lib/queryPersistence.ts';
import { clearDcatLocalPreferences } from '../lib/localData.ts';

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  failed: boolean;
}

/**
 * Last-resort guard for render crashes (for example a malformed persisted
 * snapshot that slipped validation): without a boundary the whole app
 * white-screens on every reload with no way back to Settings. The clear
 * action drops the persisted cache and DCAT preferences, then reloads into
 * a clean first-run state.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { failed: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { failed: true };
  }

  componentDidCatch(error: unknown): void {
    console.error('DCAT render failed', error);
  }

  private reload = () => {
    try {
      window.location.reload();
    } catch { /* Navigation is best-effort from a crash screen. */ }
  };

  private clearAndReload = async () => {
    try {
      await clearPersistedCache();
    } catch { /* IndexedDB may be unavailable; preferences below still clear. */ }
    try {
      // Shared with the Settings erase so the cross-tab cache-clear epoch
      // survives (see clearDcatLocalPreferences) and another tab cannot
      // persist its pre-crash snapshot back over the cleared cache.
      clearDcatLocalPreferences();
    } catch { /* Storage may be blocked; the persisted cache is already gone. */ }
    this.reload();
  };

  render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="grid min-h-screen place-items-center px-4 py-10">
        <div className="w-full max-w-md">
          <div className="rounded-xl border border-danger/20 bg-danger-soft p-6" role="alert">
            <p className="font-semibold text-danger">DCAT hit an unexpected error</p>
            <p className="mt-2 text-sm text-danger">
              The page could not be displayed. Reloading usually fixes a transient
              failure; clearing saved DCAT data also removes a damaged local cache.
              Salesforce CLI authentication is not affected.
            </p>
            <div className="mt-4 flex flex-wrap gap-2">
              <button type="button" className="btn-primary px-3 py-1.5 text-xs" onClick={this.reload}>
                Reload page
              </button>
              <button type="button" className="btn-secondary px-3 py-1.5 text-xs" onClick={() => void this.clearAndReload()}>
                Clear saved DCAT data and reload
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }
}
