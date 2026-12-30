import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import type { InventorySnapshot, OrgSummary } from '@dcat/core';
import { NAV_GROUPS, pageHref } from '../navigation.ts';
import type { Page } from '../navigation.ts';
import { buildCommandResults } from '../lib/commandSearch.ts';
import type { CommandResult } from '../lib/commandSearch.ts';
import { trapDialogFocus } from '../lib/focusTrap.ts';
import { getSidebarCollapsed, setSidebarCollapsed } from '../lib/preferences.ts';
import { workspaceBadge } from '../lib/workspace.ts';
import type { WorkspaceContext, WorkspaceMode } from '../lib/workspace.ts';
import type { ThemeController } from '../lib/useTheme.ts';
import { AppHeader } from './AppHeader.tsx';
import { CommandPalette } from './CommandPalette.tsx';
import { DcatMark } from './DcatMark.tsx';
import { Icon } from './Icon.tsx';
import type { IconName } from './Icon.tsx';

const pageIcons: Record<Page, IconName> = {
  dashboard: 'dashboard',
  orgs: 'plug',
  'data-spaces': 'layers',
  dlos: 'database',
  dmos: 'cube',
  mappings: 'route',
  'data-streams': 'stream',
  'data-transforms': 'sparkles',
  audiences: 'layers',
  erd: 'graph',
  lineage: 'route',
  'field-trace': 'route',
  'change-impact': 'shield',
  dictionary: 'book',
  settings: 'settings',
  help: 'info',
  about: 'presentation',
};

/** Pages that mirror a list Data Cloud already shows in Setup. */
const CATALOG_NOTE_PAGES = new Set<Page>(['data-spaces', 'dlos', 'dmos', 'mappings', 'data-streams']);

interface AppShellProps {
  page: Page;
  onNavigate: (page: Page) => void;
  context: WorkspaceContext | null;
  mode: WorkspaceMode;
  onToggleMode: () => void;
  isTogglingMode: boolean;
  modeNotice: string;
  modeError: string;
  onRetryMode: () => void;
  orgs: OrgSummary[];
  orgsLoading: boolean;
  selectedAlias: string | null;
  onSelectOrg: (alias: string) => void;
  theme: ThemeController;
  localDataEpoch?: number;
  inventory: InventorySnapshot | null;
  /** True while the first inventory query for the selected org is pending. */
  inventoryPending?: boolean;
  onSelectSearchResult: (result: CommandResult) => void;
  children: ReactNode;
}

interface NavigationListProps {
  page: Page;
  onNavigate: (page: Page) => void;
  label: string;
  collapsed?: boolean;
}

/** Preserve browser behavior for modified clicks while routing plain clicks. */
export function navigateFromLink(
  event: MouseEvent<HTMLAnchorElement>,
  page: Page,
  onNavigate: (page: Page) => void,
) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  onNavigate(page);
}

function NavigationList({ page, onNavigate, label, collapsed = false }: NavigationListProps) {
  return (
    <nav aria-label={label} className={`sidebar-nav flex flex-col ${collapsed ? 'gap-0' : 'gap-6'}`}>
      {NAV_GROUPS.map((group, groupIndex) => (
        <div key={group.label}>
          <p className="label-xs sidebar-group-label mb-2 px-3">{group.label}</p>
          {collapsed && groupIndex > 0 ? (
            <div aria-hidden="true" className="mx-auto my-2 h-px w-8 bg-line" />
          ) : null}
          <div className={`sidebar-nav-items flex flex-col ${collapsed ? 'gap-0.5' : 'gap-1'}`}>
            {group.items.map((item) => {
              const active = item.id === page;
              return (
                <a
                  key={item.id}
                  href={pageHref(item.id)}
                  onClick={(event) => navigateFromLink(event, item.id, onNavigate)}
                  aria-current={active ? 'page' : undefined}
                  aria-label={collapsed ? item.label : undefined}
                  title={collapsed ? item.label : undefined}
                  className={`nav-item ${active ? 'nav-item-active' : ''}`}
                >
                  <Icon name={pageIcons[item.id]} size={collapsed ? 20 : 18} />
                  <span className="sidebar-label">{item.label}</span>
                  {active ? (
                    <span aria-hidden="true" className="sidebar-active-dot ml-auto size-1.5 rounded-full bg-brand" />
                  ) : null}
                </a>
              );
            })}
          </div>
        </div>
      ))}
    </nav>
  );
}

interface MobileNavProps {
  page: Page;
  onNavigate: (page: Page) => void;
  onClose: () => void;
}

function MobileNav({ page, onNavigate, onClose }: MobileNavProps) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onCloseRef.current();
      trapDialogFocus(event, dialogRef.current);
    };
    document.addEventListener('keydown', handleKeyDown);
    closeRef.current?.focus();
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      // Restore focus only when it is still inside (or nowhere): navigating
      // from the menu deliberately moves focus to the new page's main
      // region, which this cleanup must not override back to the burger.
      const active = document.activeElement;
      if (previousFocus && (active === document.body || (active instanceof Node && dialogRef.current?.contains(active)))) {
        previousFocus.focus();
      }
    };
  }, []);

  return (
    <div className="fixed inset-0 z-50 lg:hidden">
      <button type="button" aria-label="Close navigation" onClick={onClose} className="overlay-backdrop absolute inset-0 bg-ink/30" />
      <aside
        ref={dialogRef}
        id="mobile-navigation"
        role="dialog"
        aria-modal="true"
        aria-label="Navigation"
        tabIndex={-1}
        className="overlay-panel absolute inset-y-0 left-0 flex w-[min(20rem,85vw)] flex-col border-r border-line bg-surface shadow-popover"
      >
        <div className="flex items-center justify-between border-b border-line px-4 py-4">
          <div className="flex items-center gap-2">
            <DcatMark size={32} />
            <span className="font-semibold">DCAT</span>
          </div>
          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            aria-label="Close navigation"
            className="grid size-9 place-items-center rounded-lg text-ink-soft hover:bg-surface-alt hover:text-ink"
          >
            <Icon name="close" />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto px-3 py-5">
          <NavigationList page={page} onNavigate={onNavigate} label="Mobile navigation" />
        </div>
      </aside>
    </div>
  );
}

export function AppShell({
  page,
  onNavigate,
  context,
  mode,
  onToggleMode,
  isTogglingMode,
  modeNotice,
  modeError,
  onRetryMode,
  orgs,
  orgsLoading,
  selectedAlias,
  onSelectOrg,
  theme,
  localDataEpoch = 0,
  inventory,
  inventoryPending = false,
  onSelectSearchResult,
  children,
}: AppShellProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  // The mobile nav is display:none at desktop widths. Leaving it mounted
  // across a resize would trap keyboard focus in an invisible dialog, so
  // close it the moment the desktop layout takes over.
  useEffect(() => {
    if (!menuOpen) return;
    const desktop = window.matchMedia('(min-width: 1024px)');
    const onChange = (event: MediaQueryListEvent) => {
      if (event.matches) setMenuOpen(false);
    };
    desktop.addEventListener('change', onChange);
    return () => desktop.removeEventListener('change', onChange);
  }, [menuOpen]);
  const [navCanScrollDown, setNavCanScrollDown] = useState(false);
  const navScrollRef = useRef<HTMLDivElement>(null);
  const syncNavFade = useCallback(() => {
    const element = navScrollRef.current;
    if (!element) return;
    setNavCanScrollDown(element.scrollHeight - element.scrollTop - element.clientHeight > 4);
  }, []);
  const [sidebarCollapsed, setCollapsed] = useState(getSidebarCollapsed);
  useEffect(() => {
    syncNavFade();
    window.addEventListener('resize', syncNavFade);
    return () => window.removeEventListener('resize', syncNavFade);
  }, [syncNavFade, sidebarCollapsed]);
  const [paletteOpen, setPaletteOpen] = useState(false);
  // Building the index walks every object in the inventory. Do that only while
  // search is actually open; the cached snapshot is still available on open.
  const commandResults = useMemo(
    () => paletteOpen ? buildCommandResults(inventory) : [],
    [paletteOpen, inventory],
  );
  const previousDataEpochRef = useRef(localDataEpoch);
  // The session mode is the source of truth even when no org is selected. A
  // context-less demo session must never present itself as a live workspace.
  const badge = workspaceBadge(context, mode);
  const activeMode = mode;

  const navigate = (nextPage: Page) => {
    onNavigate(nextPage);
    setMenuOpen(false);
  };

  const toggleSidebar = () => {
    const next = !sidebarCollapsed;
    setCollapsed(next);
    setSidebarCollapsed(next);
  };

  useEffect(() => {
    if (localDataEpoch === previousDataEpochRef.current) return;
    previousDataEpochRef.current = localDataEpoch;
    setCollapsed(false);
    setSidebarCollapsed(false);
  }, [localDataEpoch]);

  // Another modal/menu owns the keyboard and its portal may paint above the
  // in-root palette. Never stack two Escape handlers on one key press.
  const paletteBlocked = () => {
    const blockingDialog = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]'))
      .some((dialog) => dialog.getAttribute('aria-label') !== 'Search metadata');
    return blockingDialog || document.querySelector('[role="menu"]') !== null;
  };

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        if (paletteBlocked()) return;
        setPaletteOpen((open) => !open);
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const openPalette = () => {
    if (paletteBlocked()) return;
    setPaletteOpen(true);
  };

  // Every result kind has an owning explorer (data spaces included), so
  // selection always navigates straight there with a focus target.
  const selectSearchResult = (result: CommandResult) => {
    setPaletteOpen(false);
    onSelectSearchResult(result);
  };

  return (
    <div className="min-h-screen lg:flex">
      <a href="#main-content" className="skip-link">Skip to content</a>
      <aside
        id="desktop-sidebar"
        data-collapsed={sidebarCollapsed}
        className="sidebar hidden shrink-0 flex-col border-r border-line bg-surface lg:flex"
      >
        <a
          href={pageHref('dashboard')}
          onClick={(event) => navigateFromLink(event, 'dashboard', navigate)}
          aria-label="DCAT home"
          title="DCAT home"
          className="sidebar-header flex items-center gap-3 px-5 py-4"
        >
          <DcatMark size={40} />
          <div className="sidebar-label min-w-0">
            <p className="font-semibold tracking-tight">DCAT</p>
            <p className="truncate text-xs text-ink-soft">Data Cloud Architect Toolkit</p>
          </div>
        </a>
        <div className="relative min-h-0 flex-1">
          <div
            ref={navScrollRef}
            onScroll={syncNavFade}
            className="h-full overflow-y-auto px-3 pb-3"
          >
            <NavigationList page={page} onNavigate={navigate} label="Main navigation" collapsed={sidebarCollapsed} />
          </div>
          {navCanScrollDown ? (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 bottom-0 h-7"
              style={{ background: 'linear-gradient(to top, var(--color-surface), transparent)' }}
            />
          ) : null}
        </div>
        <div className="sidebar-footer border-t border-line p-3">
          <div className="rounded-lg bg-surface-alt p-3">
            <div
              className="sidebar-footer-heading flex items-center gap-2 text-ink-soft"
              title="Local-first - read-only metadata"
            >
              <Icon name="shield" size={16} />
              <p className="label-xs sidebar-label">Local-first</p>
              {sidebarCollapsed ? (
                <span className="sr-only">Local-first</span>
              ) : null}
            </div>
            <p className="sidebar-label sidebar-footer-note mt-1.5 text-xs text-ink-soft">
              Read-only metadata. Credentials stay in Salesforce CLI.
            </p>
          </div>
          <p className="sidebar-label sidebar-footer-tag mt-3 text-xs text-ink-faint">
            Local-first workbench
          </p>
        </div>
      </aside>

      {menuOpen ? <MobileNav page={page} onNavigate={navigate} onClose={() => setMenuOpen(false)} /> : null}

      <div className="min-w-0 flex-1">
        <AppHeader
          page={page}
          onNavigate={onNavigate}
          context={context}
          mode={mode}
          badge={badge}
          isTogglingMode={isTogglingMode}
          onToggleMode={onToggleMode}
          orgs={orgs}
          orgsLoading={orgsLoading}
          selectedAlias={selectedAlias}
          onSelectOrg={onSelectOrg}
          theme={theme}
          onOpenNavigation={() => setMenuOpen(true)}
          navOpen={menuOpen}
          sidebarCollapsed={sidebarCollapsed}
          onToggleSidebar={toggleSidebar}
          onOpenPalette={openPalette}
        />

        <main id="main-content" tabIndex={-1} className="mx-auto w-full max-w-[1600px] px-4 py-5 sm:px-6 sm:py-7 lg:px-8">
          {modeError ? (
            <div className="mb-5 flex flex-wrap items-center gap-2 rounded-lg border border-danger/20 bg-danger-soft px-4 py-2.5 text-sm text-danger" role="alert">
              <Icon name="warning" size={16} />
              <span>{modeError}</span>
              <button
                type="button"
                onClick={onRetryMode}
                disabled={isTogglingMode}
                className="btn-quiet -my-1 ml-auto px-2 font-semibold underline underline-offset-2 disabled:opacity-50"
              >
                Try again
              </button>
            </div>
          ) : null}
          {children}
          {CATALOG_NOTE_PAGES.has(page) ? (
            <p className="mt-6 text-xs text-ink-faint" role="note">
              Data Cloud also lists these under Setup. Use this page to find an object or export it, then open Field Trace, the Data Transform Explorer, or the Change Impact Analyzer for what Data Cloud does not explain.
            </p>
          ) : null}
        </main>
        {/* The live region persists so assistive tech announces transient feedback. */}
        <div className="sr-only" aria-live="polite">{modeNotice}</div>
        {modeNotice ? (
          <div className="mode-toast pointer-events-none fixed bottom-4 left-1/2 z-40 -translate-x-1/2 px-4" aria-hidden="true">
            <div className="flex items-center gap-2 rounded-full border border-line bg-surface px-4 py-2 text-sm text-ink shadow-popover">
              <Icon name="check" size={16} className="text-success" />
              <span>{modeNotice}</span>
            </div>
          </div>
        ) : null}
        {paletteOpen ? (
          <CommandPalette
            results={commandResults}
            contextLabel={badge.label}
            mode={activeMode}
            inventoryLoading={inventoryPending || inventory?.progress?.state === 'running'}
            orgSelected={Boolean(context?.alias)}
            onClose={() => setPaletteOpen(false)}
            onSelect={selectSearchResult}
            onGoToOrgs={() => navigate('orgs')}
            onToggleMode={onToggleMode}
            isTogglingMode={isTogglingMode}
          />
        ) : null}
      </div>
    </div>
  );
}
