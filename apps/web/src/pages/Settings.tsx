import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createApiVersionStatus } from '@dcat/core';
import type { ApiVersionSelection, ApiVersionStatus, BridgeStatus, ConnectorHealth } from '@dcat/core';
import { api } from '../lib/api.ts';
import {
  bridgeStatusPollIntervalMs,
  checkBridgeStatusWithWake,
  preserveBridgeRepairFlag,
} from '../lib/bridgeStatus.ts';
import { describeError, sanitizeDetail } from '../lib/userError.ts';
import { isHosted } from '../lib/hosted.ts';
import type { WorkspaceMode } from '../lib/workspace.ts';
import { invalidateDiagnosticsState } from '../lib/workspace.ts';
import type { BadgeTone } from '../components/ui/index.ts';
import { CompatibilityEditor, compatibilitySettingLabel } from '../components/CompatibilityEditor.tsx';
import { ErrorState, LoadingState } from '../components/DataStates.tsx';
import { Icon } from '../components/Icon.tsx';
import type { IconName } from '../components/Icon.tsx';
import { PageIntro } from '../components/PageIntro.tsx';
import { Badge, Button, ConfirmDialog, Panel, SectionHeading } from '../components/ui/index.ts';
import type { ThemeController } from '../lib/useTheme.ts';
import type {
  DensityPreference,
  FontSizePreference,
  ThemePalette,
  ThemePreference,
} from '../lib/preferences.ts';
import { getLoadOptionalFamilies, setLoadOptionalFamilies } from '../lib/preferences.ts';

const themeOptions: { value: ThemePreference; label: string; icon: IconName }[] = [
  { value: 'light', label: 'Light', icon: 'sun' },
  { value: 'dark', label: 'Dark', icon: 'moon' },
  { value: 'system', label: 'System', icon: 'monitor' },
];

const paletteOptions: { value: ThemePalette; label: string }[] = [
  { value: 'forest', label: 'Forest' },
  { value: 'midnight', label: 'Midnight' },
];

const fontSizeOptions: { value: FontSizePreference; label: string }[] = [
  { value: 'small', label: 'Small' },
  { value: 'medium', label: 'Medium' },
  { value: 'large', label: 'Large' },
];

const densityOptions: { value: DensityPreference; label: string }[] = [
  { value: 'comfortable', label: 'Comfortable' },
  { value: 'compact', label: 'Compact' },
];

const privacyItems: { icon: IconName; text: string }[] = [
  { icon: 'lock', text: 'No access tokens, refresh tokens, passwords, or SFDX auth URLs are requested or stored.' },
  { icon: 'shield', text: 'No customer records are queried. Only metadata and schema information are retrieved.' },
  { icon: 'database', text: 'The browser runs no CLI commands; only allowlisted typed operations run on this computer.' },
  { icon: 'check', text: 'Demo fixtures are clearly labelled and never mixed with live org results.' },
  { icon: 'database', text: 'Loaded metadata can be cached in this browser, but tokens and pairing codes are never persisted.' },
];

interface SettingsProps {
  theme: ThemeController;
  mode: WorkspaceMode;
  onClearCachedMetadata: () => Promise<void>;
  onResetSavedLayouts: () => void;
  onEraseLocalData: () => Promise<void>;
  onRefreshInventory?: () => void;
}

export function Settings({
  theme,
  mode,
  onClearCachedMetadata,
  onResetSavedLayouts,
  onEraseLocalData,
  onRefreshInventory = () => undefined,
}: SettingsProps) {
  const queryClient = useQueryClient();
  const hosted = isHosted();
  const [refreshError, setRefreshError] = useState('');
  const [compatibilityError, setCompatibilityError] = useState('');
  const [compatibilityNotice, setCompatibilityNotice] = useState('');
  const [dataNotice, setDataNotice] = useState('');
  const [dataError, setDataError] = useState('');
  const [eraseOpen, setEraseOpen] = useState(false);
  const [erasing, setErasing] = useState(false);
  const [loadOptionalFamilies, setLoadOptionalFamiliesState] = useState(() => getLoadOptionalFamilies());

  // Settings stays mounted across mode switches so its action results survive.
  // A diagnostic error from the previous mode must not survive with them.
  useEffect(() => {
    setRefreshError('');
    setCompatibilityError('');
    setCompatibilityNotice('');
  }, [mode]);

  // Demo mode never reads bridge/connector diagnostics: a live-mode status
  // must not leak into the demo view as an alert or an "Unavailable" badge.
  const diagnosticsEnabled = mode !== 'demo';

  // In hosted mode both the health badge and the bridge badge come from the
  // same relay status read; polling /api/health separately doubles KV reads and
  // lets the two indicators disagree for up to a minute.
  const healthQuery = useQuery({
    queryKey: ['health'],
    queryFn: api.health,
    enabled: !hosted && diagnosticsEnabled,
    refetchInterval: 60_000,
  });
  const bridgeQuery = useQuery({
    queryKey: ['bridge-status'],
    // Match the App root and Org Connections so the shared cache always
    // describes an explicit liveness check, never a passive read that can
    // disagree with a check the user just requested.
    queryFn: async ({ signal }) => preserveBridgeRepairFlag(
      queryClient.getQueryData<BridgeStatus>(['bridge-status']),
      hosted ? await api.checkBridgeStatus({ signal }) : await api.bridgeStatus(),
    ),
    enabled: diagnosticsEnabled,
    // The App root owns the hosted poller. Local mode has no root poller, so
    // Settings polls here with the same cadence as Org Connections.
    refetchInterval: hosted ? false : (query) => bridgeStatusPollIntervalMs(query.state.data),
  });
  const refreshCli = useMutation({
    mutationFn: async () => {
      // Hosted wakes the bridge with the same two-probe check as Org
      // Connections; local re-runs the installed CLI and reads the new snapshot.
      if (hosted) return checkBridgeStatusWithWake();
      const cli = await api.refreshCli();
      return { ...(await api.bridgeStatus()), cli };
    },
    onSuccess: async (next) => {
      setRefreshError('');
      // A passive read already in flight can resolve after this mutation and
      // overwrite the checked result. Cancel both before writing the snapshot.
      await Promise.all([
        queryClient.cancelQueries({ queryKey: ['bridge-status'] }),
        queryClient.cancelQueries({ queryKey: ['health'] }),
      ]);
      queryClient.setQueryData<BridgeStatus>(['bridge-status'], next);
      if (hosted) {
        void queryClient.invalidateQueries({ queryKey: ['health'] });
        return;
      }
      // Local health drives the CLI row; apply the refreshed CLI immediately
      // instead of waiting on a poll that may have started before the click.
      queryClient.setQueryData<ConnectorHealth>(['health'], (current) => current
        ? { ...current, cli: next.cli }
        : current);
    },
    onError: (error: Error) => setRefreshError(describeError(error, 'diagnostics').message),
  });
  const saveCompatibility = useMutation({
    mutationFn: (selection: ApiVersionSelection) => api.setCompatibility(selection),
    onSuccess: () => {
      setCompatibilityError('');
      setCompatibilityNotice('API version saved. DCAT is refreshing metadata.');
      invalidateDiagnosticsState(queryClient);
      onRefreshInventory();
    },
    onError: (error: Error) => {
      setCompatibilityNotice('');
      setCompatibilityError(describeError(error, 'compatibility').message);
    },
  });

  if (!hosted && diagnosticsEnabled && healthQuery.isPending && !healthQuery.data) {
    return <LoadingState label="Reading connector diagnostics..." />;
  }
  // A failed background poll must not replace the rest of Settings: React Query
  // keeps the last good health payload, so the panels can stay usable.
  if (!hosted && diagnosticsEnabled && healthQuery.isError && !healthQuery.data) {
    const described = describeError(healthQuery.error, 'diagnostics');
    return <ErrorState message={described.message} hint={described.hint} onRetry={() => void healthQuery.refetch()} />;
  }

  const bridge = diagnosticsEnabled ? bridgeQuery.data : undefined;
  if (hosted && diagnosticsEnabled && bridgeQuery.isPending && !bridge) {
    return <LoadingState label="Reading bridge diagnostics..." />;
  }
  if (hosted && diagnosticsEnabled && bridgeQuery.isError && !bridge) {
    const described = describeError(bridgeQuery.error, 'bridge');
    return <ErrorState message={described.message} hint={described.hint} onRetry={() => void bridgeQuery.refetch()} />;
  }

  const localHealth = healthQuery.data;
  if (!hosted && diagnosticsEnabled && !localHealth) return <LoadingState label="Reading connector diagnostics..." />;
  const health = hosted
    ? {
        status: bridge?.relay === 'unavailable' || bridge?.relay === 'stale' || (!bridge?.paired && bridge?.mode === 'live')
          ? 'degraded' as const
          : 'ok' as const,
        mode: bridge?.mode ?? 'live',
        version: bridge?.version ?? '',
        time: bridge?.lastSeenAt ?? new Date().toISOString(),
        cli: bridge?.cli ?? { installed: false, version: null, error: null },
        compatibility: bridge?.compatibility ?? createApiVersionStatus(),
      }
    : localHealth ?? {
        status: 'ok' as const,
        mode: 'demo' as const,
        version: '',
        time: new Date().toISOString(),
        cli: { installed: false, version: null, error: null },
        compatibility: createApiVersionStatus(),
      };

  const liveCompatibility = health.compatibility ?? createApiVersionStatus();
  // Demo fixtures are deliberately fixed; a live bridge setting must never leak into them.
  const compatibility: ApiVersionStatus = mode === 'demo'
    ? { ...createApiVersionStatus(), used: '65.0' }
    : liveCompatibility;
  const canChangeCompatibility = mode !== 'demo' && (!hosted || (bridge?.paired === true && bridge.relay === 'connected'));
  const compatibilityDisabledReason = mode === 'demo'
    ? 'Demo mode always uses the sample API version. Switch to live mode to change it.'
    : !hosted
      ? ''
      : bridge?.paired !== true
        ? 'Connect a bridge before changing the API version.'
        : bridge.relay === 'working'
          ? 'Wait for the bridge to finish its current operation before changing the API version.'
          : bridge.relay === 'waiting'
            ? 'Wait for the bridge to check in before changing the API version.'
            : bridge.relay === 'stale'
              ? 'Bring the bridge back online before changing the API version.'
              : bridge.relay === 'unavailable'
                ? 'Bridge status is temporarily unavailable. Refresh status before changing the API version.'
                : 'Check the bridge connection, then try again.';

  const clearMetadata = async () => {
    setDataNotice('');
    setDataError('');
    try {
      await onClearCachedMetadata();
      setDataNotice('Cached metadata cleared. DCAT is loading fresh metadata.');
    } catch {
      setDataError("Couldn't clear cached metadata. Try again in a moment.");
    }
  };

  const resetLayouts = () => {
    setDataNotice('');
    setDataError('');
    onResetSavedLayouts();
    setDataNotice('Saved ERD and Lineage layouts reset for every org.');
  };

  const eraseData = async () => {
    setErasing(true);
    setDataError('');
    try {
      await onEraseLocalData();
      setEraseOpen(false);
      // Storage was just cleared while this page stayed mounted; re-read the
      // preference so the toggle reflects the defaults erase restored.
      setLoadOptionalFamiliesState(getLoadOptionalFamilies());
      setDataNotice('All local data erased. Preferences are back to defaults.');
    } catch {
      setDataError("Couldn't erase local data. Try again in a moment.");
    } finally {
      setErasing(false);
    }
  };

  const bridgeTone: BadgeTone = bridge?.relay === 'connected'
    ? 'success'
    : bridge?.relay === 'working'
      ? 'brand'
      : bridge?.relay === 'stale'
        ? 'danger'
        : bridge?.relay === 'unavailable'
          ? 'warning'
          : bridge?.paired
            ? 'warning'
            : !hosted
              ? 'warning'
              : 'neutral';
  const bridgeLabel = bridge?.relay === 'connected'
    ? 'Connected'
    : bridge?.relay === 'working'
      ? 'Working'
      : bridge?.relay === 'stale'
        ? 'Offline'
        : bridge?.relay === 'unavailable'
          ? 'Unavailable'
          : bridge?.paired
            ? 'Waiting'
            : hosted
              ? 'Not paired'
              : 'Unavailable';
  const statusNotice = !diagnosticsEnabled
    ? null
    : bridgeQuery.isError
    ? { tone: 'warning' as const, text: hosted ? 'Bridge status is unavailable. Refresh to try again.' : 'Connector status is unavailable. Refresh to try again.' }
    : bridge?.relay === 'unavailable'
      ? { tone: 'warning' as const, text: 'Bridge status is temporarily unavailable. Refresh to try again.' }
      : bridge?.relay === 'working'
        ? { tone: 'brand' as const, text: 'The bridge is running a long operation. It will check in again when it finishes. The API version stays unchanged until then.' }
        : bridge?.relay === 'stale'
          ? { tone: 'danger' as const, text: 'The bridge has not checked in for about a minute. Check its network connection, then restart it if it is still running.' }
          : bridge?.paired && bridge.relay === 'waiting'
            ? { tone: 'warning' as const, text: 'Waiting for the bridge to check in. Operations will run as soon as it reconnects.' }
            : null;
  // Demo mode has no bridge or connector to report on; only the fixed sample
  // API version facts belong there.
  const facts = diagnosticsEnabled
    ? [
        { label: hosted ? 'Bridge status' : 'Connector status', value: <Badge tone={bridgeTone} dot>{bridgeLabel}</Badge> },
        {
          label: hosted ? 'Bridge version' : 'Connector version',
          // The hosted relay has its own version; only the paired bridge knows the
          // installed agent version. Local mode has no paired agent, so its connector
          // version remains the source of truth and is labelled as the connector.
          value: hosted ? bridge?.agentVersion ?? '—' : health.version,
        },
        {
          label: 'Salesforce CLI version',
          value: health.cli.installed && health.cli.version ? `v${health.cli.version}` : 'Not detected',
        },
        {
          label: 'Salesforce API version',
          value: compatibility.used ? `v${compatibility.used}` : 'Not verified',
        },
        {
          label: 'API version setting',
          value: compatibilitySettingLabel(compatibility, !diagnosticsEnabled),
        },
      ]
    : [
        {
          label: 'Salesforce API version',
          value: compatibility.used ? `v${compatibility.used}` : 'Not verified',
        },
        {
          label: 'API version setting',
          value: compatibilitySettingLabel(compatibility, true),
        },
      ];

  return (
    <>
      <PageIntro
        title="Settings & Diagnostics"
        description={hosted
          ? 'Bridge health, API compatibility, appearance, and the data DCAT keeps in this browser.'
          : 'Local connector health, API compatibility, appearance, and the data DCAT keeps in this browser.'}
      />

      <div className="grid gap-5 xl:grid-cols-2">
        <Panel>
          <SectionHeading
            title={hosted ? 'Bridge and API compatibility' : 'Local connector and API compatibility'}
            description={hosted
              ? 'Bridge health and the Salesforce versions DCAT uses in live mode.'
              : 'Local connector health and the Salesforce versions DCAT uses in live mode.'}
            action={
              <Button
                variant="secondary"
                onClick={() => refreshCli.mutate()}
                disabled={refreshCli.isPending || !diagnosticsEnabled}
                title={!diagnosticsEnabled ? 'Demo mode uses sample data — switch to live mode to check the bridge or connector.' : undefined}
                icon={<Icon name="refresh" size={15} />}
              >
                {refreshCli.isPending ? 'Checking...' : 'Refresh status'}
              </Button>
            }
          />
          {refreshError && diagnosticsEnabled ? (
            <div className="mb-4 flex flex-wrap items-center gap-2 rounded-lg border border-danger/20 bg-danger-soft px-4 py-2.5 text-sm text-danger" role="alert">
              <span>{refreshError}</span>
              <button
                type="button"
                onClick={() => {
                  setRefreshError('');
                  refreshCli.mutate();
                }}
                className="font-semibold underline underline-offset-2"
              >
                Try again
              </button>
            </div>
          ) : null}
          {diagnosticsEnabled && healthQuery.isError ? (
            <div className="mb-4 flex flex-wrap items-center gap-2 rounded-lg border border-warning/20 bg-warning-soft px-3 py-2 text-sm text-warning" role="alert">
              <Icon name="warning" size={16} />
              <span>Diagnostics refresh failed: {describeError(healthQuery.error, 'diagnostics').message} Showing the last successful check.</span>
              <button
                type="button"
                onClick={() => void healthQuery.refetch()}
                className="font-semibold underline underline-offset-2"
              >
                Try again
              </button>
            </div>
          ) : null}
          <dl className="divide-y divide-line rounded-lg border border-line text-sm">
            {facts.map((fact) => (
              <div key={fact.label} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                <dt className="text-ink-soft">{fact.label}</dt>
                <dd className="min-w-0 break-words text-right font-medium text-ink">{fact.value}</dd>
              </div>
            ))}
          </dl>
          {diagnosticsEnabled && health.cli.error ? (
            <p className="mt-4 rounded-lg border border-warning/20 bg-warning-soft px-3 py-2 text-sm text-warning">
              {sanitizeDetail(health.cli.error, "Salesforce CLI is installed, but its version check failed. Use Refresh status, or reinstall it if the problem continues.")}
            </p>
          ) : null}
          {!diagnosticsEnabled ? (
            <p className="mt-4 text-xs text-ink-faint" role="note">
              Demo mode uses sample data. Bridge and connector diagnostics appear in live mode.
            </p>
          ) : null}
          {statusNotice ? (
            <p
              className={`mt-4 rounded-lg px-3 py-2 text-sm ${
                statusNotice.tone === 'danger'
                  ? 'border border-danger/20 bg-danger-soft text-danger'
                  : statusNotice.tone === 'brand'
                    ? 'border border-brand/20 bg-brand-soft text-brand'
                    : 'border border-warning/20 bg-warning-soft text-warning'
              }`}
              role={statusNotice.tone === 'danger' || statusNotice.tone === 'warning' ? 'alert' : 'status'}
            >
              {statusNotice.text}
            </p>
          ) : null}
          {mode !== 'demo' && compatibility.probeStatus && compatibility.probeStatus !== 'available' ? (
            <p className="mt-4 rounded-lg border border-warning/20 bg-warning-soft px-3 py-2 text-sm text-warning" role="status">
              DCAT checked the org's version list but could not read it. The selected version stays in use.
            </p>
          ) : null}
          <CompatibilityEditor
            status={compatibility}
            canChange={canChangeCompatibility}
            disabledReason={compatibilityDisabledReason}
            saving={saveCompatibility.isPending}
            error={compatibilityError}
            notice={compatibilityNotice}
            onSave={(selection) => saveCompatibility.mutateAsync(selection).then(() => undefined)}
          />
        </Panel>

        <Panel>
          <SectionHeading title="Appearance" description="Switch themes here or use the toggle in the header." />
          <div
            className="inline-flex rounded-lg border border-line bg-surface-alt p-1"
            role="group"
            aria-label="Theme preference"
          >
            {themeOptions.map((option) => (
              <button
                key={option.value}
                type="button"
                onClick={() => theme.choose(option.value)}
                aria-pressed={theme.preference === option.value}
                className={`inline-flex items-center gap-2 rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
                  theme.preference === option.value
                    ? 'bg-brand-soft text-brand'
                    : 'text-ink-soft hover:bg-surface hover:text-ink'
                }`}
              >
                <Icon name={option.icon} size={16} />
                {option.label}
              </button>
            ))}
          </div>
          <p className="mt-3 text-xs text-ink-faint">
            Currently showing the <span className="font-medium text-ink-soft">{theme.resolved}</span> theme
            {theme.resolved === 'dark' ? ` with the ${theme.palette === 'midnight' ? 'Midnight' : 'Forest'} palette` : ''}.
            {theme.preference === 'system' ? ' Follows your device preference automatically.' : ''}
          </p>
          <div className="mt-4 divide-y divide-line rounded-lg border border-line">
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
              <div className="min-w-0">
                <p className="text-sm font-medium text-ink">Dark palette</p>
                <p className="mt-1 text-xs text-ink-soft">
                  Applies whenever dark mode is active, including a dark system preference.
                </p>
              </div>
              <div
                className="inline-flex rounded-lg border border-line bg-surface-alt p-0.5"
                role="group"
                aria-label="Dark palette"
              >
                {paletteOptions.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    onClick={() => theme.choosePalette(option.value)}
                    aria-pressed={theme.palette === option.value}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium capitalize transition-colors ${
                      theme.palette === option.value
                        ? 'bg-brand-soft text-brand'
                        : 'text-ink-soft hover:bg-surface hover:text-ink'
                    }`}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
              <div className="min-w-0">
                <label htmlFor="appearance-font-size" className="text-sm font-medium text-ink">Font size</label>
                <p className="mt-1 text-xs text-ink-soft">
                  Scales text across the workbench, not just this page.
                </p>
              </div>
              <select
                id="appearance-font-size"
                className="input min-h-9 py-1.5 sm:w-40"
                value={theme.fontSize}
                onChange={(event) => theme.chooseFontSize(event.target.value as FontSizePreference)}
              >
                {fontSizeOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
              <div className="min-w-0">
                <label htmlFor="appearance-density" className="text-sm font-medium text-ink">Interface density</label>
                <p className="mt-1 text-xs text-ink-soft">
                  Adjusts panel and control spacing throughout DCAT.
                </p>
              </div>
              <select
                id="appearance-density"
                className="input min-h-9 py-1.5 sm:w-40"
                value={theme.density}
                onChange={(event) => theme.chooseDensity(event.target.value as DensityPreference)}
              >
                {densityOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </div>
          </div>
        </Panel>

        <Panel className="xl:col-span-2">
          <SectionHeading
            title="Stored data"
            description="What stays in this browser, and how to remove it."
          />
          <p className="mt-1 text-sm text-ink-soft">
            DCAT caches org lists and loaded inventory snapshots here for up to 7 days so reloads are fast.
            It also remembers your mode, selected org, hidden orgs, theme, appearance settings, sidebar state, and ERD/Lineage layouts.
            Access tokens, pairing codes, and customer records are never persisted.
          </p>
          {dataNotice ? (
            <p className="mt-4 rounded-lg border border-success/20 bg-success-soft px-3 py-2 text-sm text-success" role="status">
              {dataNotice}
            </p>
          ) : null}
          {dataError && !eraseOpen ? (
            <p className="mt-4 rounded-lg border border-danger/20 bg-danger-soft px-3 py-2 text-sm text-danger" role="alert">
              {dataError}
            </p>
          ) : null}
          <div className="mt-4 divide-y divide-line rounded-lg border border-line">
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
              <div className="min-w-0">
                <label htmlFor="settings-optional-families" className="text-sm font-medium text-ink">
                  Load audience and profile definitions
                </label>
                <p className="mt-1 text-xs text-ink-soft">
                  Turn off to skip Calculated Insights, Segments, Activations, Targets, Identity Resolution, Data Graphs, Data Actions and Action Targets. Turning it off makes refreshes shorter. Applies on the next refresh.
                </p>
              </div>
              <input
                id="settings-optional-families"
                type="checkbox"
                className="min-h-6 min-w-6 accent-brand"
                checked={loadOptionalFamilies}
                onChange={(event) => {
                  setLoadOptionalFamilies(event.target.checked);
                  setLoadOptionalFamiliesState(event.target.checked);
                  setDataNotice(
                    event.target.checked
                      ? 'Audience and profile definitions will load on the next refresh.'
                      : 'Audience and profile definitions will be skipped on the next refresh.',
                  );
                  setDataError('');
                }}
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
              <div className="min-w-0">
                <p className="text-sm font-medium text-ink">Clear cached metadata</p>
                <p className="mt-1 text-xs text-ink-soft">
                  Deletes saved org lists and inventory snapshots. DCAT fetches fresh metadata for the current workspace;
                  your preferences stay as they are.
                </p>
              </div>
              <Button variant="secondary" onClick={() => void clearMetadata()} icon={<Icon name="refresh" size={15} />}>
                Clear cached metadata
              </Button>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
              <div className="min-w-0">
                <p className="text-sm font-medium text-ink">Reset saved layouts</p>
                <p className="mt-1 text-xs text-ink-soft">
                  Deletes ERD and Lineage filters, node positions, and viewports for every org. Metadata and other
                  preferences stay.
                </p>
              </div>
              <Button variant="secondary" onClick={resetLayouts} icon={<Icon name="graph" size={15} />}>
                Reset saved layouts
              </Button>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
              <div className="min-w-0">
                <p className="text-sm font-medium text-ink">Erase all local data</p>
                <p className="mt-1 text-xs text-ink-soft">
                  Deletes cached metadata and every DCAT preference in this browser. In hosted mode it also resets
                  bridge pairing and stops the running bridge. The app returns to Demo mode and clears your saved org
                  selection. This does not sign you out or change Salesforce CLI authentication.
                </p>
              </div>
              <Button variant="danger" onClick={() => { setDataNotice(''); setDataError(''); setEraseOpen(true); }} icon={<Icon name="warning" size={15} />}>
                Erase all local data
              </Button>
            </div>
          </div>
        </Panel>

        <Panel className="xl:col-span-2">
          <SectionHeading title="Privacy and data handling" description="Designed for architecture discovery, not record access." />
          <ul className="space-y-3 text-sm text-ink-soft">
            {privacyItems.map((item) => (
              <li key={item.text} className="flex items-start gap-3">
                <Icon name={item.icon} size={17} className="mt-0.5 text-brand" />
                <span>{item.text}</span>
              </li>
            ))}
          </ul>
        </Panel>
      </div>

      {eraseOpen ? (
        <ConfirmDialog
          title="Erase all local data?"
          description={
            <>
              <p>This removes everything DCAT has saved in this browser:</p>
              <ul className="mt-2 list-inside list-disc space-y-1">
                <li>Cached org lists and inventory snapshots</li>
                <li>Mode, selected org, and hidden orgs</li>
                <li>Theme, appearance settings, sidebar state, and saved ERD/Lineage layouts</li>
                <li>Hosted bridge pairing and its cached status</li>
              </ul>
            </>
          }
          consequences={
            <div className="space-y-2 rounded-lg border border-line bg-surface-alt px-3 py-2.5 text-xs text-ink-soft">
              <p className="font-medium text-ink">This does not touch:</p>
              <p>The bridge installation · Salesforce CLI authentication · Your sign-in</p>
              <p>
                Cached metadata will be fetched again. Saved preferences return to defaults and cannot be restored.
              </p>
            </div>
          }
          confirmLabel="Erase all local data"
          cancelLabel="Keep my data"
          error={dataError}
          busy={erasing}
          onConfirm={() => void eraseData()}
          onClose={() => { if (!erasing) setEraseOpen(false); }}
        />
      ) : null}
    </>
  );
}
