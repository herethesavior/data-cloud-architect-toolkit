import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useIsRestoring, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { BridgeStatus, DataMapping, DataStream, InventorySnapshot, OrgSummary, ResourceFamily, SessionInfo } from '@dcat/core';
import { api, ApiError, getSession, setCachedSession } from './lib/api.ts';
import type { InventoryRequestOptions } from './lib/api.ts';
import { bridgeStatusPollIntervalMs, preserveBridgeRepairFlag } from './lib/bridgeStatus.ts';
import { mergeInventorySnapshot } from './lib/inventoryMerge.ts';
import { ALL_REFRESH_FAMILIES, refreshScopeForPage } from './lib/refreshScope.ts';
import { settleInterruptedInventory } from './lib/inventorySettlement.ts';
import { describeError } from './lib/userError.ts';
import {
  clearDcatCachedMetadata,
  clearDcatDiagnostics,
  clearDcatLocalPreferences,
  clearDcatSavedLayouts,
} from './lib/localData.ts';
import { isHosted } from './lib/hosted.ts';
import { resetNoticeDismissals } from './lib/noticeDismissal.ts';
import type { CommandResult } from './lib/commandSearch.ts';
import { streamRowKey } from './lib/streamDetail.ts';
import { InventoryActionsProvider } from './lib/inventoryActions.tsx';
import type { OrgListState } from './lib/inventoryActions.tsx';
import {
  getHiddenOrgs,
  getModePreference,
  getSelectedOrg,
  setHiddenOrgs,
  setModePreference,
  setSelectedOrg,
} from './lib/preferences.ts';
import { refreshModeOrgList } from './lib/orgListRefresh.ts';
import { orgsQueryOptions, persistedQueryOptions } from './lib/queryPersistence.ts';
import { useTheme } from './lib/useTheme.ts';
import { usePageMetadata } from './lib/seo.ts';
import { useInventory } from './lib/useInventory.ts';
import { useTransformDetailPrefetch } from './lib/useTransforms.ts';
import type { FocusObject } from './lib/objectDetail.ts';
import { encodeFocus, FOCUS_QUERY_PARAM, mappingFocusKey, pageForFocus, readFocus } from './lib/focusLink.ts';
import { clearWorkspaceCaches, createWorkspaceContext, invalidateWorkspaceState, orgsQueryKey } from './lib/workspace.ts';
import type { WorkspaceContext, WorkspaceMode } from './lib/workspace.ts';
import { AppShell } from './components/AppShell.tsx';
import { ErrorState, LoadingState } from './components/DataStates.tsx';
import { Dashboard } from './pages/Dashboard.tsx';
import { OrgConnections } from './pages/OrgConnections.tsx';
import { Settings } from './pages/Settings.tsx';
import { DataSpaces } from './pages/DataSpaces.tsx';
import { DloExplorer, DmoExplorer } from './components/ObjectExplorer.tsx';
import { MappingExplorer } from './pages/MappingExplorer.tsx';
import { DataStreamExplorer } from './pages/DataStreamExplorer.tsx';
import { DataTransformExplorer } from './pages/DataTransformExplorer.tsx';
import { AudiencesProfiles } from './pages/AudiencesProfiles.tsx';
import { ErdExplorer } from './pages/ErdExplorer.tsx';
import { DataLineageExplorer } from './pages/DataLineageExplorer.tsx';
import { DataDictionary } from './pages/DataDictionary.tsx';
import { HelpPage } from './pages/HelpPage.tsx';
import { AboutPage } from './pages/AboutPage.tsx';
import { ChangeImpactAnalyzer } from './pages/ChangeImpactAnalyzer.tsx';
import { eraseAssistantData } from './lib/ask/erase.ts';
import { FieldTrace } from './pages/FieldTrace.tsx';
import { dropForeignPageParams, isLegacyPageHash, pageFromLocation, pagePath, writePagePath } from './navigation.ts';
import type { Page } from './navigation.ts';

function BootScreen({ error, hint, onRetry }: { error?: string; hint?: string; onRetry?: () => void }) {
  return (
    <div className="grid min-h-screen place-items-center px-4 py-10">
      <div className="w-full max-w-md">
        <div className="mb-6 flex items-center justify-center gap-3">
          <span className="grid size-11 place-items-center rounded-xl bg-brand text-on-brand">
            <svg aria-hidden="true" fill="none" height={22} stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} viewBox="0 0 24 24" width={22}>
              <path d="m12 3 1.6 4.4L18 9l-4.4 1.6L12 15l-1.6-4.4L6 9l4.4-1.6L12 3Z" />
              <path d="m19 15 .7 1.8L21.5 17.5l-1.8.7L19 20l-.7-1.8-1.8-.7 1.8-.7L19 15Z" />
            </svg>
          </span>
          <div>
            <p className="font-semibold tracking-tight">DCAT</p>
            <p className="text-xs text-ink-soft">Data Cloud Architect Toolkit</p>
          </div>
        </div>
        {error ? (
          <ErrorState message={error} hint={hint} onRetry={onRetry} />
        ) : (
          <LoadingState label="Loading DCAT..." />
        )}
      </div>
    </div>
  );
}

export function App() {
  const queryClient = useQueryClient();
  const isRestoring = useIsRestoring();
  const hosted = isHosted();
  const sessionQuery = useQuery({ queryKey: ['session'], queryFn: getSession, staleTime: Number.POSITIVE_INFINITY });
  const mode: WorkspaceMode = sessionQuery.data?.mode ?? 'demo';
  // The Worker creates its session cookie on /api/session. Hosted queries wait
  // for that response so parallel first-load requests cannot create competing cookies.
  const sessionReady = Boolean(sessionQuery.data);
  const bridgeStatusQuery = useQuery({
    queryKey: ['bridge-status'],
    // One root poller in both builds: the check wakes a hosted bridge and
    // reads local connector health through the same api contract.
    queryFn: async ({ signal }) => preserveBridgeRepairFlag(
      queryClient.getQueryData<BridgeStatus>(['bridge-status']),
      await api.checkBridgeStatus({ signal }),
    ),
    enabled: sessionReady && mode === 'live',
    // Pairing can finish while the user is on another page. Keep polling here so
    // the root org gate notices without requiring a return to bridge setup.
    refetchInterval: (query) => bridgeStatusPollIntervalMs(query.state.data),
  });
  const orgsQuery = useQuery({
    queryKey: orgsQueryKey(mode),
    queryFn: ({ signal }) => api.orgs({ signal }),
    // The mode lives in the session response. Waiting for it prevents a live
    // reload from briefly retrieving orgs under the demo key. Hosted live also
    // waits for pairing; an unpaired org.list is an expected failure, not an
    // error to surface before setup.
    enabled: sessionReady && (!hosted || mode === 'demo' || bridgeStatusQuery.data?.paired === true),
    ...orgsQueryOptions(),
  });

  const [page, setPage] = useState<Page>(() => pageFromLocation(window.location));
  const [selectedAlias, setSelectedAlias] = useState<string | null>(() => getSelectedOrg());
  const [hiddenAliases, setHiddenAliases] = useState<string[]>(() => getHiddenOrgs());
  const [modeNotice, setModeNotice] = useState('');
  const [modeError, setModeError] = useState('');
  // Remount the page subtree after a data action so mounted explorers rebuild
  // their observers against the newly fetched caches.
  const [dataEpoch, setDataEpoch] = useState(0);
  // Only a full erase changes this; a cache clear must not reset the sidebar.
  const [preferencesEpoch, setPreferencesEpoch] = useState(0);
  const [focusObject, setFocusObject] = useState<FocusObject | null>(() => readFocus());

  const pageRef = useRef(page);
  pageRef.current = page;
  const refreshScope = useMemo(() => refreshScopeForPage(page), [page]);
  /**
   * All page navigation goes through one writer so a cross-family focus travels
   * with the URL. A plain href still opens the exact item; this path keeps the
   * same target for back/forward and removes stale page-owned parameters.
   */
  const go = useCallback((nextPage: Page, focus: FocusObject | null) => {
    const changingPage = nextPage !== pageRef.current;
    const url = new URL(window.location.href);
    // Page-owned params (Help topic, Audiences tab, Change Impact scope) are
    // only meaningful on their own page. Drop foreign ones on any page
    // change; params belonging to the destination survive because several
    // flows (Dictionary/field "Analyze impact", Dashboard step chips) write
    // them into the URL just before navigating. On a same-page cross-link,
    // drop them too: the receiving view re-derives its own state from the
    // focus (Audiences re-syncs its tab), so a stale value from before the
    // link would otherwise fight the selection it opens.
    if (changingPage || focus) {
      dropForeignPageParams(url, nextPage);
      // A focus link into Audiences re-derives its tab from the focus, so a
      // stale tab param must not fight the selection it opens.
      if (nextPage === 'audiences' && focus) url.searchParams.delete('tab');
    }
    if (focus) url.searchParams.set(FOCUS_QUERY_PARAM, encodeFocus(focus));
    else url.searchParams.delete(FOCUS_QUERY_PARAM);
    url.pathname = pagePath(nextPage);
    url.hash = '';
    const next = `${url.pathname}${url.search}`;
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (next !== current) window.history.pushState(null, '', next);
    setPage(nextPage);
    setFocusObject(focus);
    // A new page starts at the top; retaining the previous view's scroll
    // position (clamped) hides the heading and first controls of the new one.
    if (changingPage) {
      window.scrollTo(0, 0);
      // Move focus with the view: keyboard/screen-reader users activated the
      // nav control, and leaving focus there silently strands them before
      // the new page's content. Drawer-opening focuses still take over.
      document.getElementById('main-content')?.focus({ preventScroll: true });
    }
  }, []);
  const navigate = useCallback((nextPage: Page) => go(nextPage, null), [go]);

  /**
   * Drop a handled focus from the URL without a history entry. State-only
   * clears (mode switch, hiding the selected org) would otherwise leave a
   * stale `?focus=` that a reload or shared link silently replays.
   */
  const clearFocusParamFromUrl = () => {
    const url = new URL(window.location.href);
    if (!url.searchParams.has(FOCUS_QUERY_PARAM)) return;
    url.searchParams.delete(FOCUS_QUERY_PARAM);
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  };

  /**
   * Explorers call this once a deep-link focus has settled (opened or ruled
   * out). The selection now lives in page state, so drop the URL param in
   * place: leaving it would replay the stale drawer on reload and after the
   * user picks a different item by hand.
   */
  const handleFocusHandled = useCallback(() => {
    setFocusObject(null);
    clearFocusParamFromUrl();
    // clearFocusParamFromUrl reads window.location directly; it is stable to
    // call from this handler for the component's lifetime.
  }, []);

  usePageMetadata(page);

  const modeAppliedRef = useRef<string | null>(null);
  const failedModeRef = useRef<WorkspaceMode>('demo');
  const orgsControllerRef = useRef<AbortController | null>(null);
  const theme = useTheme();

  const visibleOrgs = useMemo(
    () => (orgsQuery.data ?? []).filter((org) =>
      (mode !== 'live' || org.source !== 'demo-fixture') && !hiddenAliases.includes(org.alias)),
    [orgsQuery.data, mode, hiddenAliases],
  );
  const selectedOrg = visibleOrgs.find((org) => org.alias === selectedAlias) ?? null;
  const context = useMemo(() => createWorkspaceContext(mode, selectedOrg), [mode, selectedOrg]);
  const inventoryQuery = useInventory(context);
  // Warm transform detail bundles one at a time behind inventory loading, on
  // whichever page is open, so opening a transform later is instant. This is
  // a client-side prefetch only: it never gates inventory settlement.
  useTransformDetailPrefetch(context, inventoryQuery.data ?? null);
  const retryOrgs = useCallback(() => void orgsQuery.refetch(), [orgsQuery.refetch]);
  const orgList = useMemo<OrgListState>(() => {
    if (orgsQuery.isFetching) return { status: 'checking' };
    if (orgsQuery.isError) {
      const described = describeError(orgsQuery.error, 'orgs');
      return { status: 'error', ...described, retry: retryOrgs };
    }
    return { status: 'idle' };
  }, [orgsQuery.isFetching, orgsQuery.isError, orgsQuery.error, retryOrgs]);

  const activeContextIdRef = useRef<string | null>(context?.contextId ?? null);
  activeContextIdRef.current = context?.contextId ?? null;
  const refreshControllerRef = useRef<AbortController | null>(null);
  const resumeControllerRef = useRef<AbortController | null>(null);
  const refreshContextRef = useRef<string | null>(context?.contextId ?? null);
  const modePendingRef = useRef(false);
  // Automatic writes resume only after an explicit post-erase choice. Otherwise
  // effects would immediately re-save the mode and org the erase just removed.
  const persistPreferencesRef = useRef(true);
  // Block the mode-restore effect while the erase is mid-flight: it would see a
  // demo session and the not-yet-erased live preference and switch back to live.
  const eraseInProgressRef = useRef(false);

  const cancelRefresh = () => {
    refreshControllerRef.current?.abort();
    resumeControllerRef.current?.abort();
    refreshControllerRef.current = null;
    resumeControllerRef.current = null;
  };

  const settleInventoryAfterStop = (key: readonly ['inventory', string], contextId: string) => {
    if (contextId !== activeContextIdRef.current) return;
    const latest = queryClient.getQueryData<InventorySnapshot>(key);
    if (!latest) return;
    queryClient.setQueryData<InventorySnapshot>(key, settleInterruptedInventory(latest));
  };

  // Context consumers should rerender for state changes, not because the root
  // created ten fresh callbacks on every progressive inventory snapshot.
  const actionsContextRef = useRef(context);
  const actionsInventoryRef = useRef(inventoryQuery.data);
  const toggleModeRef = useRef<() => void>(() => undefined);
  const retryModeRef = useRef<() => void>(() => undefined);
  const cancelRefreshRef = useRef(cancelRefresh);
  const refreshInventoryRef = useRef<(families?: readonly ResourceFamily[]) => Promise<void>>(
    () => Promise.resolve(),
  );
  const resumeInventoryRef = useRef<(family?: ResourceFamily) => void>(() => undefined);
  actionsContextRef.current = context;
  actionsInventoryRef.current = inventoryQuery.data;
  cancelRefreshRef.current = cancelRefresh;

  const goToOrgs = useCallback(() => navigate('orgs'), [navigate]);
  const onToggleMode = useCallback(() => toggleModeRef.current(), []);
  const onRetryMode = useCallback(() => retryModeRef.current(), []);
  const onCancelRefresh = useCallback(() => cancelRefreshRef.current(), []);
  const onRefreshInventory = useCallback(() => {
    // Context consumers are fire-and-forget (the mutation state surfaces the
    // error); Settings awaits the settled variant below instead.
    void refreshInventoryRef.current()?.catch(() => undefined);
  }, []);
  const onRefreshInventorySettled = useCallback(
    (families?: readonly ResourceFamily[]) => refreshInventoryRef.current(families),
    [],
  );
  // Recovery after a terminal delivery failure is always whole-inventory: the
  // previous session is gone, so no family can be treated as already loaded.
  const onContinueInventory = useCallback(() => refreshInventoryRef.current(ALL_REFRESH_FAMILIES), []);
  const onResumeDiscovery = useCallback((family?: ResourceFamily) => resumeInventoryRef.current(family), []);

  // Stop an in-flight refresh in the same tick as a context change. The query
  // cache clear alone cannot cancel a manually invoked inventory request, and a
  // late success could otherwise repopulate a cache that was just discarded.
  const resetWorkspaceState = (activeContextId: string | null) => {
    refreshControllerRef.current?.abort();
    refreshControllerRef.current = null;
    resumeControllerRef.current?.abort();
    resumeControllerRef.current = null;
    refreshContextRef.current = activeContextId;
    clearWorkspaceCaches(queryClient, activeContextId);
    // Mutation errors live on the mutation, not the query cache. A failure from
    // the previous org must not be displayed under the newly selected one.
    refreshInventory.reset();
    resumeInventory.reset();
  };

  const stopInFlightDiscovery = () => {
    refreshControllerRef.current?.abort();
    refreshControllerRef.current = null;
    resumeControllerRef.current?.abort();
    resumeControllerRef.current = null;
  };

  const resumePreferencePersistence = () => {
    persistPreferencesRef.current = true;
  };

  // Scoped to re-fetchable data: dropping the session or diagnostics cache here
  // would flash a boot screen over a Settings action.
  const clearCachedMetadata = async () => {
    stopInFlightDiscovery();
    await clearDcatCachedMetadata(queryClient);
    setDataEpoch((value) => value + 1);
  };

  const resetSavedLayouts = () => {
    clearDcatSavedLayouts();
    setDataEpoch((value) => value + 1);
  };

  const { mutate: mutateMode, mutateAsync: setModeAsync, isPending: isTogglingMode } = useMutation({
    mutationFn: (input: { mode: 'live' | 'demo'; erase?: boolean }) => api.setMode(input.mode, { erase: input.erase }),
    onSuccess: async (result, requestedInput) => {
      const requestedMode = requestedInput.mode;
      try {
        // Update the cached session first so the mode-aware org query cannot read
        // the previous mode's fixtures when it is re-enabled.
        const session = sessionQuery.data;
        if (session) {
          const nextSession: SessionInfo = { ...session, mode: result.mode };
          setCachedSession(nextSession);
          queryClient.setQueryData<SessionInfo>(['session'], nextSession);
        }
        // Cancel an in-flight org fetch before replacing the cache. Without
        // this, a late response could repopulate one mode's orgs under the other
        // mode's label. Removing the old mode also drops its persisted snapshot.
        const previousMode = session?.mode ?? mode;
        // Captured before the status cache is cleared below. Hosted live must not
        // run an explicit org.list while the bridge is unpaired; the enabled root
        // observer will fetch it once the polled status reports a pairing.
        const bridgePaired = queryClient.getQueryData<BridgeStatus>(['bridge-status'])?.paired === true;
        orgsControllerRef.current?.abort();
        orgsControllerRef.current = null;
        await queryClient.cancelQueries({ queryKey: orgsQueryKey(previousMode) });
        queryClient.removeQueries({ queryKey: orgsQueryKey(previousMode) });
        resetWorkspaceState(null);
        // Diagnostics are only invalidated elsewhere: their cached payloads and
        // mutation errors would otherwise keep describing the previous mode.
        queryClient.removeQueries({ queryKey: ['bridge-status'] });
        queryClient.removeQueries({ queryKey: ['health'] });
        refreshInventory.reset();
        resumeInventory.reset();
        setFocusObject(null);
        clearFocusParamFromUrl();
        if (persistPreferencesRef.current) setModePreference(requestedMode);
        setSelectedAlias(null);
        if (persistPreferencesRef.current) setSelectedOrg(null);
        // The connector exposes a different org list in each mode. When the
        // pairing gate allows it, refresh it so a mode switch cannot leave the
        // UI stuck on the previous mode's orgs. Seed then fetch with an explicit
        // queryFn so the unobserved new key cannot flash "Missing queryFn".
        if (!hosted || result.mode === 'demo' || bridgePaired) {
          const controller = new AbortController();
          orgsControllerRef.current = controller;
          void refreshModeOrgList(queryClient, result.mode, controller.signal)
            .catch(() => undefined)
            .finally(() => {
              if (orgsControllerRef.current === controller) orgsControllerRef.current = null;
            });
        }
        setModeError('');
        setModeNotice(requestedMode === 'demo'
          ? 'Now using demo mode - sample metadata only.'
          : 'Now using live mode - reading metadata from your Salesforce CLI.');
      } finally {
        modePendingRef.current = false;
      }
    },
    onError: (error, requestedInput) => {
      modePendingRef.current = false;
      modeAppliedRef.current = null;
      failedModeRef.current = requestedInput.mode;
      const described = describeError(error, 'mode');
      setModeError(`${described.message}${described.hint ? ` ${described.hint}` : ''}`);
    },
  });

  const eraseLocalData = async () => {
    stopInFlightDiscovery();
    persistPreferencesRef.current = false;
    eraseInProgressRef.current = true;
    try {
      // Reset the server session first. If the connector is offline, nothing in
      // this browser has been erased yet and the user can safely retry. Unpair
      // also revokes the hosted bridge token so the old process stops polling.
      if (hosted) await api.unpairBridge();
      // Erase hard-clears connector sessions; a plain mode switch suspends.
      await setModeAsync({ mode: 'demo', erase: true });
      await clearDcatCachedMetadata(queryClient);
      await clearDcatDiagnostics(queryClient);
      clearDcatLocalPreferences();
      // The assistant's key, cached settings, request record, and token count go too.
      await eraseAssistantData();
      resetNoticeDismissals();
      setHiddenAliases([]);
      theme.reset();
      modeAppliedRef.current = null;
      modePendingRef.current = false;
      setDataEpoch((value) => value + 1);
      setPreferencesEpoch((value) => value + 1);
    } catch (error) {
      // A failed erase must leave the app in its normal persistence mode.
      persistPreferencesRef.current = true;
      throw error;
    } finally {
      eraseInProgressRef.current = false;
    }
  };

  // Settings owns inline results for its data actions; remounting it from its
  // own callback would discard the result the user needs to read. Org
  // Connections owns live alias and connect results, so a mode change must
  // remount it or those strings would survive into demo mode.
  const contentKey = page === 'settings'
    ? 'settings'
    : page === 'orgs'
      ? `orgs-${mode}-${dataEpoch}`
      : `${page}-${context?.contextId ?? 'none'}-${dataEpoch}`;

  const refreshInventory = useMutation({
    mutationFn: async ({ target, families }: {
      target: WorkspaceContext | null;
      families?: readonly ResourceFamily[];
    }) => {
      if (!target?.alias) throw new Error('Select an org first.');
      // One inventory generation at a time: a refresh and a resume both write
      // partial rows into the same cache key, so either must supersede the other.
      refreshControllerRef.current?.abort();
      resumeControllerRef.current?.abort();
      const controller = new AbortController();
      refreshControllerRef.current = controller;
      refreshContextRef.current = target.contextId;
      const key = ['inventory', target.contextId] as const;
      try {
        // The automatic query owns the same relay slot. Stop it before queueing
        // refresh work so two generations cannot interleave in one cache key.
        await queryClient.cancelQueries({ queryKey: key });
        const snapshot = await api.inventory(target.alias, {
          force: true,
          families,
          signal: controller.signal,
          onSnapshot: (incoming) => {
            if (refreshControllerRef.current !== controller || target.contextId !== activeContextIdRef.current) return;
            queryClient.setQueryData<InventorySnapshot>(
              key,
              mergeInventorySnapshot(queryClient.getQueryData<InventorySnapshot>(key), incoming),
            );
          },
        });
        if (refreshControllerRef.current === controller && target.contextId === activeContextIdRef.current) {
          queryClient.setQueryData<InventorySnapshot>(key, mergeInventorySnapshot(queryClient.getQueryData<InventorySnapshot>(key), snapshot));
          // Cached transform bundles (60s stale time) would otherwise serve
          // pre-refresh detail over the freshly refreshed seed row.
          void queryClient.invalidateQueries({ queryKey: ['transforms', target.contextId] });
        }
        return snapshot;
      } catch (error) {
        settleInventoryAfterStop(key, target.contextId);
        // Partial batches may already have merged before the stop; stale
        // bundles must not outlive them.
        if (target.contextId === activeContextIdRef.current) {
          void queryClient.invalidateQueries({ queryKey: ['transforms', target.contextId] });
        }
        throw error;
      } finally {
        if (refreshControllerRef.current === controller) refreshControllerRef.current = null;
      }
    },
    onError: (error) => {
      // Cancellation is a user action, not a failure worth surfacing as an error.
      if (error instanceof ApiError && error.code === 'ABORTED') return;
    },
  });

  const resumeInventory = useMutation({
    mutationFn: async ({ target, sessionId, family }: {
      target: WorkspaceContext | null;
      sessionId?: string;
      family?: ResourceFamily;
    }) => {
      if (!target?.alias) throw new Error('Select an org first.');
      resumeControllerRef.current?.abort();
      refreshControllerRef.current?.abort();
      const controller = new AbortController();
      resumeControllerRef.current = controller;
      refreshContextRef.current = target.contextId;
      const key = ['inventory', target.contextId] as const;
      try {
        await queryClient.cancelQueries({ queryKey: key });
        const requestOptions: InventoryRequestOptions = {
          signal: controller.signal,
          onSnapshot: (incoming) => {
            if (resumeControllerRef.current !== controller || target.contextId !== activeContextIdRef.current) return;
            queryClient.setQueryData<InventorySnapshot>(
              key,
              mergeInventorySnapshot(queryClient.getQueryData<InventorySnapshot>(key), incoming),
            );
          },
        };
        // Without a resumable checkpoint, start a fresh full session inside this
        // mutation so the UI stays in its resuming state until rows arrive.
        const snapshot = await api.inventory(target.alias, sessionId
          ? { ...requestOptions, sessionId, resume: true, family }
          : { ...requestOptions, force: true });
        if (resumeControllerRef.current === controller && target.contextId === activeContextIdRef.current) {
          queryClient.setQueryData<InventorySnapshot>(key, mergeInventorySnapshot(queryClient.getQueryData<InventorySnapshot>(key), snapshot));
          void queryClient.invalidateQueries({ queryKey: ['transforms', target.contextId] });
        }
        return snapshot;
      } catch (error) {
        settleInventoryAfterStop(key, target.contextId);
        if (target.contextId === activeContextIdRef.current) {
          void queryClient.invalidateQueries({ queryKey: ['transforms', target.contextId] });
        }
        throw error;
      } finally {
        if (resumeControllerRef.current === controller) resumeControllerRef.current = null;
      }
    },
    onError: (error) => {
      if (error instanceof ApiError && error.code === 'ABORTED') return;
    },
  });

  refreshInventoryRef.current = async (families) => {
    await refreshInventory.mutateAsync({
      target: actionsContextRef.current,
      families: families ?? refreshScope.families,
    });
  };
  resumeInventoryRef.current = (family) => {
    const sessionId = actionsInventoryRef.current?.progress?.sessionId ?? undefined;
    resumeInventory.mutate({ target: actionsContextRef.current, sessionId, family });
  };

  const inventoryActionsValue = useMemo(() => ({
    context,
    mode,
    orgList,
    onGoToOrgs: goToOrgs,
    onToggleMode,
    isTogglingMode,
    refreshInventory: onRefreshInventory,
    refreshFamilies: onRefreshInventorySettled,
    refreshScope,
    continueInventory: onContinueInventory,
    cancelRefresh: onCancelRefresh,
    isRefreshingInventory: refreshInventory.isPending,
    refreshError: !refreshInventory.error || refreshInventory.error instanceof ApiError && refreshInventory.error.code === 'ABORTED'
      ? ''
      : describeError(refreshInventory.error, 'inventory').message,
    refreshAttempt: refreshInventory.submittedAt,
    resumeDiscovery: onResumeDiscovery,
    isResumingDiscovery: resumeInventory.isPending,
    resumeError: !resumeInventory.error || resumeInventory.error instanceof ApiError && resumeInventory.error.code === 'ABORTED'
      ? ''
      : describeError(resumeInventory.error, 'inventory').message,
    resumeAttempt: resumeInventory.submittedAt,
  }), [
    context,
    mode,
    orgList,
    goToOrgs,
    onToggleMode,
    isTogglingMode,
    onRefreshInventory,
    onRefreshInventorySettled,
    onContinueInventory,
    refreshScope,
    onCancelRefresh,
    refreshInventory.isPending,
    refreshInventory.error,
    refreshInventory.submittedAt,
    onResumeDiscovery,
    resumeInventory.isPending,
    resumeInventory.error,
    resumeInventory.submittedAt,
  ]);

  useEffect(() => {
    const nextContextId = context?.contextId ?? null;
    if (refreshContextRef.current !== nextContextId) {
      refreshControllerRef.current?.abort();
      resumeControllerRef.current?.abort();
      refreshControllerRef.current = null;
      resumeControllerRef.current = null;
      // Mutation errors are global to the mutation instance, so a failure from
      // the previous org must not be displayed under the newly selected org.
      refreshInventory.reset();
      resumeInventory.reset();
    }
    refreshContextRef.current = nextContextId;
  }, [context?.contextId]);

  useEffect(() => () => {
    refreshControllerRef.current?.abort();
    resumeControllerRef.current?.abort();
    orgsControllerRef.current?.abort();
  }, []);

  // Feedback is transient: it confirms the switch without becoming permanent chrome.
  useEffect(() => {
    if (!modeNotice) return;
    const timer = window.setTimeout(() => setModeNotice(''), 5000);
    return () => window.clearTimeout(timer);
  }, [modeNotice]);

  // The URL is the source of truth for deep links and browser history.
  useEffect(() => {
    const syncPageFromUrl = () => {
      const hash = window.location.hash;
      const focus = readFocus(window.location.search);
      let nextPage = pageFromLocation(window.location);
      // A focus target names its owning page. A link pasted onto the wrong
      // path (or left over from another view) should land where the item
      // lives instead of being silently ignored there.
      if (focus && pageForFocus(focus) !== nextPage) nextPage = pageForFocus(focus);
      const changedPage = nextPage !== pageRef.current;
      setPage(nextPage);
      setFocusObject(focus);
      // Back/Forward is a page change too: match click navigation (go()) by
      // restarting at the top with focus on the new page's main region, so
      // keyboard users are not stranded on <body> when the control they
      // were on unmounts with the outgoing page. (Initial mount has
      // pageRef already equal, so this never steals focus on load.)
      if (changedPage) {
        window.scrollTo(0, 0);
        // ...unless focus is inside a still-open AppShell modal (command
        // palette, mobile nav): moving it to <main> would strand the user
        // behind the modal with nowhere to type. Those surfaces persist
        // across pages and keep their own focus trap.
        const active = document.activeElement;
        const mainContent = document.getElementById('main-content');
        if (!active || active === document.body
          || (active instanceof HTMLElement && mainContent?.contains(active))) {
          mainContent?.focus({ preventScroll: true });
        }
      }
      const needsCanonicalUrl =
        window.location.pathname !== pagePath(nextPage) || (Boolean(hash) && isLegacyPageHash(hash));
      if (needsCanonicalUrl) {
        // Canonicalizing a mistyped or legacy path must not carry another
        // page's params along: /bogus?target=… would otherwise preload
        // Change Impact the next time its link is clicked.
        const url = new URL(window.location.href);
        dropForeignPageParams(url, nextPage);
        window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
        writePagePath(nextPage, 'replace');
      }
    };
    // Skip links are fragment-only and never change the view, so a bare
    // #main-content hashchange is not a navigation. Back/Forward, however,
    // must always re-sync from the path: returning to a skip-link entry
    // carries that hash, and ignoring it would strand the previous view
    // under an address bar that names another page.
    const syncFromHashChange = () => {
      if (window.location.hash.replace(/^#/, '').toLowerCase() === 'main-content') return;
      syncPageFromUrl();
    };
    syncPageFromUrl();
    window.addEventListener('popstate', syncPageFromUrl);
    window.addEventListener('hashchange', syncFromHashChange);
    return () => {
      window.removeEventListener('popstate', syncPageFromUrl);
      window.removeEventListener('hashchange', syncFromHashChange);
    };
  }, []);

  useEffect(() => {
    const session = sessionQuery.data;
    if (!session || eraseInProgressRef.current) return;
    const storedPreference = getModePreference();
    const preferredMode = storedPreference ?? 'demo';
    if (session.mode === preferredMode) {
      if (!storedPreference && persistPreferencesRef.current) setModePreference(session.mode);
      return;
    }
    const transitionKey = `${session.mode}->${preferredMode}`;
    if (modePendingRef.current || modeAppliedRef.current === transitionKey) return;
    modeAppliedRef.current = transitionKey;
    modePendingRef.current = true;
    mutateMode({ mode: preferredMode });
    // `mutate` is stable; depending on the whole mutation object re-ran this
    // effect after every failure and created a retry loop.
  }, [sessionQuery.data, mutateMode]);

  useEffect(() => {
    // Restored orgs arrive asynchronously, and the mode needed to read them
    // comes from the session. Acting on an empty list in that gap would clear
    // the saved alias and discard the snapshot being restored.
    if (isRestoring || !sessionReady) return;
    // An unsettled org query (first fetch in flight, cache just cleared, or a
    // failed fetch awaiting retry) must not be read as "no orgs": persisting
    // a null selection here would silently switch the user to the first org
    // once the list lands. A settled empty list still clears the selection.
    if (orgsQuery.data === undefined) return;
    if (selectedAlias && visibleOrgs.some((org) => org.alias === selectedAlias)) return;
    const first = visibleOrgs[0] ?? null;
    resetWorkspaceState(createWorkspaceContext(mode, first)?.contextId ?? null);
    setSelectedAlias(first?.alias ?? null);
    if (persistPreferencesRef.current) setSelectedOrg(first?.alias ?? null);
  }, [isRestoring, sessionReady, visibleOrgs, selectedAlias, mode, queryClient, orgsQuery.data]);

  if (sessionQuery.isPending) return <BootScreen />;
  if (sessionQuery.isError) {
    const described = describeError(sessionQuery.error, 'session');
    return (
      <BootScreen
        error={described.message}
        hint={described.hint}
        onRetry={() => void sessionQuery.refetch()}
      />
    );
  }

  const selectOrg = (alias: string) => {
    resumePreferencePersistence();
    // A connect can finish after a mode switch, invoking a callback whose
    // closure still holds the previous mode. The cached session is authoritative.
    const currentMode = queryClient.getQueryData<SessionInfo>(['session'])?.mode ?? mode;
    // Read the cache directly: a just-connected org may be present before the
    // observing query has re-rendered, and inventory must start in this tick.
    const cachedOrgs = queryClient.getQueryData<OrgSummary[]>(orgsQueryKey(currentMode)) ?? [];
    const next = createWorkspaceContext(currentMode, cachedOrgs.find((org) => org.alias === alias) ?? null);
    resetWorkspaceState(next?.contextId ?? null);
    setFocusObject(null);
    clearFocusParamFromUrl();
    setSelectedAlias(alias);
    setSelectedOrg(alias);
    // Selecting an org returns to the Dashboard to establish the new context.
    navigate('dashboard');
  };

  const hideOrg = (alias: string) => {
    resumePreferencePersistence();
    const next = hiddenAliases.includes(alias) ? hiddenAliases : [...hiddenAliases, alias];
    setHiddenOrgs(next);
    setHiddenAliases(next);
    if (selectedAlias === alias) {
      resetWorkspaceState(null);
      setFocusObject(null);
      clearFocusParamFromUrl();
      setSelectedAlias(null);
      setSelectedOrg(null);
    }
  };

  const restoreOrg = (alias: string) => {
    resumePreferencePersistence();
    const next = hiddenAliases.filter((entry) => entry !== alias);
    setHiddenOrgs(next);
    setHiddenAliases(next);
  };

  const toggleMode = () => {
    if (modePendingRef.current) return;
    resumePreferencePersistence();
    modeAppliedRef.current = null;
    modePendingRef.current = true;
    setModeError('');
    mutateMode({ mode: mode === 'demo' ? 'live' : 'demo' });
  };

  const retryMode = () => {
    if (modePendingRef.current) return;
    resumePreferencePersistence();
    modePendingRef.current = true;
    setModeError('');
    mutateMode({ mode: failedModeRef.current });
  };
  toggleModeRef.current = toggleMode;
  retryModeRef.current = retryMode;

  /** Open a specific item in its family, from search or a cross-link. */
  const openTarget = (target: FocusObject) => {
    go(pageForFocus(target), target);
  };

  const selectSearchResult = (result: CommandResult) => {
    if (result.kind === 'stream') {
      // Focus by row key so a duplicate-named stream opens the exact stream
      // clicked, not the first same-named one (plain names still work as a
      // fallback inside findStreamForFocus).
      openTarget({ kind: 'stream', apiName: streamRowKey(result.raw as DataStream) });
    } else if (result.kind === 'data-space' || result.kind === 'dlo' || result.kind === 'dmo' || result.kind === 'transform'
      || result.kind === 'insight' || result.kind === 'segment' || result.kind === 'activation'
      || result.kind === 'activation-target' || result.kind === 'identity-resolution'
      || result.kind === 'data-graph' || result.kind === 'data-action' || result.kind === 'data-action-target') {
      openTarget({ kind: result.kind, apiName: result.apiName });
    } else if (result.kind === 'mapping') {
      const mapping = result.raw as DataMapping;
      openTarget({ kind: 'mapping', apiName: mappingFocusKey(mapping) });
    }
  };

  const content = (() => {
    switch (page) {
      case 'dashboard':
        return <Dashboard context={context} mode={mode} onNavigate={navigate} onFocusObject={openTarget} />;
      case 'orgs':
        return (
          <OrgConnections
            mode={mode}
            selectedAlias={selectedAlias}
            onSelect={selectOrg}
            hiddenAliases={hiddenAliases}
            onRemoveOrg={hideOrg}
            onRestoreOrg={restoreOrg}
          />
        );
      case 'settings':
        return (
          <Settings
            theme={theme}
            mode={mode}
            onClearCachedMetadata={clearCachedMetadata}
            onResetSavedLayouts={resetSavedLayouts}
            onEraseLocalData={eraseLocalData}
            onRefreshInventory={onRefreshInventorySettled}
          />
        );
      case 'data-spaces':
        return <DataSpaces context={context} focusObject={focusObject} onFocusHandled={handleFocusHandled} onFocusObject={openTarget} />;
      case 'dlos':
        return <DloExplorer context={context} focusObject={focusObject} onFocusHandled={handleFocusHandled} onNavigate={navigate} onFocusObject={openTarget} />;
      case 'dmos':
        return <DmoExplorer context={context} focusObject={focusObject} onFocusHandled={handleFocusHandled} onNavigate={navigate} onFocusObject={openTarget} />;
      case 'mappings':
        return (
          <MappingExplorer
            context={context}
            focusObject={focusObject}
            onFocusHandled={handleFocusHandled}
            onFocusObject={openTarget}
          />
        );
      case 'data-streams':
        return (
          <DataStreamExplorer
            context={context}
            focusObject={focusObject}
            onFocusHandled={handleFocusHandled}
            onFocusObject={openTarget}
          />
        );
      case 'data-transforms':
        return (
          <DataTransformExplorer
            context={context}
            focusObject={focusObject}
            onFocusHandled={handleFocusHandled}
            onFocusObject={openTarget}
            onNavigate={navigate}
          />
        );
      case 'audiences':
        return (
          <AudiencesProfiles
            context={context}
            focusObject={focusObject}
            onFocusHandled={handleFocusHandled}
            onFocusObject={openTarget}
            onNavigate={navigate}
          />
        );
      case 'erd':
        return (
          <ErdExplorer
            context={context}
            focusObject={focusObject}
            onFocusHandled={handleFocusHandled}
            onFocusObject={openTarget}
            onNavigate={navigate}
          />
        );
      case 'lineage':
        return (
          <DataLineageExplorer
            context={context}
            focusObject={focusObject}
            onFocusHandled={handleFocusHandled}
            onFocusObject={openTarget}
            onNavigate={navigate}
          />
        );
      case 'field-trace':
        return <FieldTrace context={context} onNavigate={navigate} onFocusObject={openTarget} />;
      case 'change-impact':
        return <ChangeImpactAnalyzer context={context} onNavigate={navigate} onFocusObject={openTarget} />;
      case 'dictionary':
        return <DataDictionary context={context} onNavigate={navigate} onFocusObject={openTarget} />;
      case 'help':
        return <HelpPage onNavigate={navigate} />;
      case 'about':
        return <AboutPage onNavigate={navigate} />;
    }
  })();

  return (
    <InventoryActionsProvider value={inventoryActionsValue}>
      <AppShell
        page={page}
        onNavigate={navigate}
        context={context}
        mode={mode}
        onToggleMode={onToggleMode}
        isTogglingMode={isTogglingMode}
        modeNotice={modeNotice}
        modeError={modeError}
        onRetryMode={onRetryMode}
        orgs={visibleOrgs}
        orgsLoading={orgsQuery.isFetching}
        selectedAlias={selectedAlias}
        onSelectOrg={selectOrg}
        theme={theme}
        inventory={inventoryQuery.data ?? null}
        inventoryPending={Boolean(context) && inventoryQuery.isPending}
        onSelectSearchResult={selectSearchResult}
        localDataEpoch={preferencesEpoch}
      >
        {/* Explorers remount on context change to reset local filters and search.
            Org Connections keeps its two-step action state while selection moves. */}
        <div key={contentKey} className="page-enter">{content}</div>
      </AppShell>
    </InventoryActionsProvider>
  );
}
