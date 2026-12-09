import { useState } from 'react';
import type { ResourceFamily, RetrievalStatus } from '@dcat/core';
import { downloadTextFile, exportCsvTable, exportInventoryJson, exportInventoryMarkdown } from '@dcat/exporters';
import { pagePath } from '../navigation.ts';
import type { Page } from '../navigation.ts';
import { ExportMenu } from '../components/ExportMenu.tsx';
import type { ExportMenuItem } from '../components/ExportMenu.tsx';
import { ExportNotice } from '../components/ExportNotice.tsx';
import { InventoryBoundary } from '../components/InventoryBoundary.tsx';
import { NoOrgState } from '../components/NoOrgState.tsx';
import { Icon } from '../components/Icon.tsx';
import type { IconName } from '../components/Icon.tsx';
import { PageIntro } from '../components/PageIntro.tsx';
import { Badge, Button, Panel, SectionHeading } from '../components/ui/index.ts';
import type { BadgeTone } from '../components/ui/index.ts';
import { snapshotCountLabel } from '../lib/inventoryDisplay.ts';
import { discoverySummary, safeDateText } from '../lib/inventory.ts';
import { useInventoryActions } from '../lib/inventoryActions.tsx';
import { sanitizeDetail } from '../lib/userError.ts';
import {
  attentionItems,
  data360NotEnabled,
  discoveryStages,
  unavailableOptionalFamilies,
  resourceStatusMessage,
  retryableFamilyCount,
  statusLabel,
} from '../lib/resourceStatus.ts';
import type { ResourceStageState } from '../lib/resourceStatus.ts';
import { useInventory } from '../lib/useInventory.ts';
import type { WorkspaceContext, WorkspaceMode } from '../lib/workspace.ts';

interface DashboardProps {
  context: WorkspaceContext | null;
  mode: WorkspaceMode;
  onNavigate: (page: Page) => void;
}

function statusTone(status: RetrievalStatus): BadgeTone {
  if (status === 'available') return 'success';
  if (status === 'partial' || status === 'unsupported') return 'warning';
  if (status === 'error' || status === 'forbidden') return 'danger';
  return 'neutral';
}

function stageTone(state: ResourceStageState): BadgeTone {
  if (state === 'complete') return 'success';
  if (state === 'loading') return 'brand';
  if (state === 'partial') return 'warning';
  if (state === 'blocked') return 'danger';
  return 'neutral';
}

function humanize(value: string): string {
  const acronyms: Record<string, string> = { dlos: 'DLOs', dmos: 'DMOs' };
  if (acronyms[value]) return acronyms[value];
  return value.replace(/[-_]/g, ' ').replace(/\b\w/g, (character) => character.toUpperCase());
}

export function Dashboard({ context, mode, onNavigate }: DashboardProps) {
  const query = useInventory(context);
  const inventoryActions = useInventoryActions();
  const [exportMessage, setExportMessage] = useState('');

  if (!context) {
    return (
      <>
        <PageIntro
          title="Dashboard"
          description="A single view of your discovered Data 360 inventory."
        />
        <NoOrgState />
      </>
    );
  }

  return (
    <InventoryBoundary query={query} context={context}>
      {(inventory, freshness) => {
        const summary = discoverySummary(inventory);
        const stages = discoveryStages(inventory);
        const retryableCount = retryableFamilyCount(inventory);
        const data360Unavailable = data360NotEnabled(inventory);
        const attentionWarnings = attentionItems(inventory);
        const unavailableOptional = unavailableOptionalFamilies(inventory);

        const download = (format: 'csv' | 'json' | 'markdown') => {
          if (format === 'csv') {
            const contents = exportCsvTable(
              ['Resource family', 'Status', 'Items', 'Endpoint', 'Detail'],
              inventory.capabilities.map((capability) => [
                capability.family,
                capability.status,
                capability.itemCount,
                capability.endpoint,
                resourceStatusMessage(capability),
              ]),
            );
            downloadTextFile(`dcat-discovery-${inventory.org.alias}.csv`, contents, 'text/csv');
          } else if (format === 'markdown') {
            downloadTextFile(
              `dcat-inventory-${inventory.org.alias}.md`,
              exportInventoryMarkdown(inventory),
              'text/markdown',
            );
          } else {
            downloadTextFile(
              `dcat-inventory-${inventory.org.alias}.json`,
              exportInventoryJson(inventory),
              'application/json',
            );
          }
          setExportMessage(`${format === 'markdown' ? 'Markdown' : format.toUpperCase()} export downloaded.`);
        };

        const exportItems: ExportMenuItem[] = [
          { id: 'csv', label: 'CSV', description: 'Discovery summary', icon: 'download', onSelect: () => download('csv') },
          { id: 'json', label: 'JSON', description: 'Current snapshot', icon: 'download', onSelect: () => download('json') },
          { id: 'markdown', label: 'Markdown', description: 'Architecture summary', icon: 'book', onSelect: () => download('markdown') },
        ];

        const familyCount = (
          family: ResourceFamily,
          loaded: number,
        ): string => snapshotCountLabel(inventory, family, loaded);
        const metrics: { label: string; value: string; page: Page; icon: IconName; tab?: string }[] = [
          { label: 'Data Spaces', value: familyCount('data-spaces', inventory.dataSpaces.length), page: 'data-spaces', icon: 'layers' },
          { label: 'DLOs', value: familyCount('dlos', inventory.dlos.length), page: 'dlos', icon: 'database' },
          { label: 'DMOs', value: familyCount('dmos', inventory.dmos.length), page: 'dmos', icon: 'cube' },
          { label: 'Mappings', value: familyCount('mappings', inventory.mappings.length), page: 'mappings', icon: 'route' },
          { label: 'Streams', value: familyCount('data-streams', inventory.dataStreams.length), page: 'data-streams', icon: 'stream' },
          { label: 'Transforms', value: familyCount('data-transforms', inventory.dataTransforms.length), page: 'data-transforms', icon: 'sparkles' },
          { label: 'Segments', value: familyCount('segments', (inventory.segments ?? []).length), page: 'audiences', icon: 'layers', tab: 'segments' },
          { label: 'Activations', value: familyCount('activations', (inventory.activations ?? []).length), page: 'audiences', icon: 'stream', tab: 'activations' },
          { label: 'Targets', value: familyCount('activation-targets', (inventory.activationTargets ?? []).length), page: 'audiences', icon: 'plug', tab: 'targets' },
          { label: 'Identity', value: familyCount('identity-resolutions', (inventory.identityResolutions ?? []).length), page: 'audiences', icon: 'graph', tab: 'identity' },
          { label: 'Graphs', value: familyCount('data-graphs', (inventory.dataGraphs ?? []).length), page: 'audiences', icon: 'graph', tab: 'graphs' },
          { label: 'Actions', value: familyCount('data-actions', (inventory.dataActions ?? []).length), page: 'audiences', icon: 'sparkles', tab: 'actions' },
          { label: 'Action Targets', value: familyCount('data-action-targets', (inventory.dataActionTargets ?? []).length), page: 'audiences', icon: 'plug', tab: 'action-targets' },
          { label: 'Insights', value: familyCount('calculated-insights', (inventory.calculatedInsights ?? []).length), page: 'audiences', icon: 'sparkles', tab: 'insights' },
        ];
        const flowSteps: { label: string; value: string; icon: IconName }[] = [
          { label: 'Data Spaces', value: familyCount('data-spaces', inventory.dataSpaces.length), icon: 'layers' },
          { label: 'Data Streams', value: familyCount('data-streams', inventory.dataStreams.length), icon: 'stream' },
          { label: 'Data Lake Objects', value: familyCount('dlos', inventory.dlos.length), icon: 'database' },
          { label: 'Mappings', value: familyCount('mappings', inventory.mappings.length), icon: 'route' },
          { label: 'Data Model Objects', value: familyCount('dmos', inventory.dmos.length), icon: 'cube' },
          { label: 'Data Transforms', value: familyCount('data-transforms', inventory.dataTransforms.length), icon: 'sparkles' },
          { label: 'Identity', value: familyCount('identity-resolutions', (inventory.identityResolutions ?? []).length), icon: 'graph' },
          { label: 'Data Graphs', value: familyCount('data-graphs', (inventory.dataGraphs ?? []).length), icon: 'graph' },
          { label: 'Data Actions', value: familyCount('data-actions', (inventory.dataActions ?? []).length), icon: 'sparkles' },
          { label: 'Action Targets', value: familyCount('data-action-targets', (inventory.dataActionTargets ?? []).length), icon: 'plug' },
          { label: 'Insights', value: familyCount('calculated-insights', (inventory.calculatedInsights ?? []).length), icon: 'sparkles' },
          { label: 'Segments', value: familyCount('segments', (inventory.segments ?? []).length), icon: 'layers' },
          { label: 'Activations', value: familyCount('activations', (inventory.activations ?? []).length), icon: 'stream' },
          { label: 'Targets', value: familyCount('activation-targets', (inventory.activationTargets ?? []).length), icon: 'plug' },
        ];
        const quickLinks: { label: string; description: string; page: Page; icon: IconName }[] = [
          { label: 'Data Spaces', description: 'Boundaries and ownership', page: 'data-spaces', icon: 'layers' },
          { label: 'DLO Explorer', description: 'Raw ingested objects', page: 'dlos', icon: 'database' },
          { label: 'DMO Explorer', description: 'Unified model objects', page: 'dmos', icon: 'cube' },
          { label: 'Mapping Explorer', description: 'Source-to-target lineage', page: 'mappings', icon: 'route' },
          { label: 'Data Stream Explorer', description: 'Ingestion streams and cadence', page: 'data-streams', icon: 'stream' },
          { label: 'Data Transform Explorer', description: 'Batch and streaming transforms', page: 'data-transforms', icon: 'sparkles' },
          { label: 'Audiences & Profiles', description: 'Segments, activations, identity, graphs, actions', page: 'audiences', icon: 'layers' },
          { label: 'ERD Explorer', description: 'Relationships and certainty', page: 'erd', icon: 'graph' },
          { label: 'Data Lineage Explorer', description: 'End-to-end grounded flow', page: 'lineage', icon: 'route' },
          { label: 'Data Dictionary', description: 'Fields and exports', page: 'dictionary', icon: 'book' },
        ];

        return (
          <div className="space-y-6">
            <ExportNotice mode={mode} />
            {exportMessage ? <p className="text-xs text-ink-soft" role="status">{exportMessage}</p> : null}
            <section className="panel hero-glow overflow-hidden">
              <div className="p-5 sm:p-6 lg:p-7">
                <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1.15fr)_minmax(280px,0.85fr)] xl:gap-10">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone={mode === 'demo' ? 'warning' : 'success'} dot>
                        {mode === 'demo' ? 'Sample inventory' : 'Live org metadata'}
                      </Badge>
                      {freshness}
                    </div>
                    <h2 className="mt-4 max-w-2xl text-[1.9rem] leading-[1.12] font-semibold tracking-[-0.02em] text-balance text-ink sm:text-[2.4rem]">
                      Your Data 360 model,{' '}
                      <span className="hero-title-accent">clearly mapped.</span>
                    </h2>
                    <p className="mt-3 max-w-xl text-[15px] leading-[1.6] text-pretty text-ink-soft">
                      Trace data spaces through lake objects, model objects, and mappings — with provenance on every finding.
                    </p>
                    <div className="mt-5 flex flex-wrap gap-2.5">
                      <Button
                        variant="primary"
                        onClick={() => onNavigate('dlos')}
                        icon={<Icon name="arrowRight" size={17} />}
                      >
                        Explore the inventory
                      </Button>
                      <Button variant="secondary" onClick={() => onNavigate('orgs')} icon={<Icon name="plug" size={17} />}>
                        Manage connections
                      </Button>
                      <ExportMenu items={exportItems} />
                    </div>
                    <p className="mt-3 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-ink-faint">
                      <span>Read-only metadata</span>
                      <span aria-hidden="true">·</span>
                      <span>No credentials in the browser</span>
                      <span aria-hidden="true">·</span>
                      <span>Local-first</span>
                    </p>
                  </div>

                  <div className="hero-map rounded-xl border border-line p-4 shadow-panel">
                    <div className="flex items-start justify-between gap-3">
                      <p className="label-xs">Snapshot</p>
                      <Icon name="graph" size={18} className="text-brand" />
                    </div>
                    <dl className="mt-2 divide-y divide-line">
                      <div className="flex items-baseline justify-between gap-4 py-2">
                        <dt className="shrink-0 text-xs text-ink-faint">Org</dt>
                        <dd className="truncate text-sm font-medium text-ink" title={inventory.org.alias}>{inventory.org.alias}</dd>
                      </div>
                      <div className="flex items-baseline justify-between gap-4 py-2">
                        <dt className="shrink-0 text-xs text-ink-faint">Generated</dt>
                        <dd className="truncate text-sm font-medium tabular-nums text-ink" title={safeDateText(inventory.generatedAt, 'time unavailable')}>{safeDateText(inventory.generatedAt, 'time unavailable')}</dd>
                      </div>
                      <div className="flex items-baseline justify-between gap-4 py-2">
                        <dt className="shrink-0 text-xs text-ink-faint">API version</dt>
                        <dd className="text-sm font-medium tabular-nums text-ink">v{inventory.apiVersion ?? '—'}</dd>
                      </div>
                      <div className="flex items-baseline justify-between gap-4 py-2">
                        <dt className="shrink-0 text-xs text-ink-faint">Families</dt>
                        <dd className="text-sm font-medium tabular-nums text-ink">
                          {summary.available} of {summary.total} available{summary.partial > 0 ? ` · ${summary.partial} partial` : ''}
                        </dd>
                      </div>
                    </dl>
                    {unavailableOptional.length > 0 ? (
                      <p className="mt-3 border-t border-line pt-2 text-xs text-ink-faint" role="note">
                        Not available in this org: {unavailableOptional.join(', ')}
                      </p>
                    ) : null}
                  </div>
                </div>

                <div className="mt-6 border-t border-line pt-5">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                    <p className="label-xs">Inventory path</p>
                    <p className="text-xs text-ink-soft">Boundary to model to output</p>
                  </div>
                  <ol aria-label="Inventory path from data spaces to activation targets" className="mt-3 grid grid-cols-2 gap-2 lg:flex lg:flex-wrap lg:items-center lg:gap-x-2 lg:gap-y-2">
                    {flowSteps.map((step, index) => (
                      <li key={step.label} className="flex min-w-0 items-center gap-2">
                        <span className="flow-chip w-full lg:w-auto">
                          <span className="flow-node-icon hidden lg:grid">
                            <Icon name={step.icon} size={15} />
                          </span>
                          <span className="min-w-0 truncate text-xs font-medium text-ink lg:text-[13px]" title={step.label}>{step.label}</span>
                          <span className="ml-auto shrink-0 text-xs font-semibold tabular-nums text-ink lg:text-[13px]">{step.value}</span>
                        </span>
                        {index < flowSteps.length - 1 ? (
                          <Icon name="arrowRight" size={14} className="hidden shrink-0 text-ink-faint lg:block" />
                        ) : null}
                      </li>
                    ))}
                  </ol>
                </div>
              </div>
            </section>

            <section aria-labelledby="inventory-metrics">
              <SectionHeading
                id="inventory-metrics"
                title="Inventory at a glance"
                description="Select a metric to open the matching explorer."
              />
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5 xl:grid-cols-7">
                {metrics.map((metric) => metric.tab ? (
                  <a
                    key={metric.label}
                    href={`${pagePath(metric.page)}?tab=${metric.tab}`}
                    onClick={(event) => {
                      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                      event.preventDefault();
                      onNavigate(metric.page);
                      const url = new URL(window.location.href);
                      url.searchParams.set('tab', metric.tab!);
                      // Replace (not push) so Back returns to the Dashboard in
                      // one step instead of landing on the default tab first.
                      window.history.replaceState(null, '', `${url.pathname}${url.search}`);
                      window.dispatchEvent(new PopStateEvent('popstate'));
                    }}
                    className="metric-card"
                  >
                    <Icon name={metric.icon} size={18} className="text-brand" />
                    <span className="mt-3 text-2xl font-semibold tabular-nums text-ink">{metric.value}</span>
                    <span className="text-xs text-ink-soft">{metric.label}</span>
                  </a>
                ) : (
                  <button
                    key={metric.label}
                    type="button"
                    onClick={() => onNavigate(metric.page)}
                    className="metric-card"
                  >
                    <Icon name={metric.icon} size={18} className="text-brand" />
                    <span className="mt-3 text-2xl font-semibold tabular-nums text-ink">{metric.value}</span>
                    <span className="text-xs text-ink-soft">{metric.label}</span>
                  </button>
                ))}
              </div>
            </section>

            <Panel>
              <SectionHeading
                title="Discovery stages"
                description="Each stage reflects the capability results in the current snapshot, not a guessed progress percentage."
                action={retryableCount > 0 && inventoryActions ? (
                  <Button
                    variant="secondary"
                    onClick={inventoryActions.refreshInventory}
                    disabled={inventoryActions.isRefreshingInventory}
                    icon={<Icon name="refresh" size={15} className={inventoryActions.isRefreshingInventory ? 'animate-spin' : undefined} />}
                  >
                    Retry {retryableCount} failed {retryableCount === 1 ? 'family' : 'families'}
                  </Button>
                ) : undefined}
              />
              <ol className="grid grid-cols-1 gap-2 md:grid-cols-2">
                {stages.map((stage) => (
                  <li key={stage.id} className="rounded-lg border border-line bg-surface-alt px-3 py-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-sm font-medium text-ink">{stage.label}</p>
                      <Badge tone={stageTone(stage.state)}>{statusLabel(stage.state)}</Badge>
                    </div>
                    <p className="mt-1 break-words text-xs text-ink-soft">{stage.detail}</p>
                  </li>
                ))}
              </ol>
            </Panel>

            <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1.35fr)_minmax(0,0.65fr)]">
              <Panel className="min-w-0">
                <SectionHeading
                  title="Discovery health"
                  description={`${summary.available} of ${summary.total} families available · ${summary.partial} partial${
                    summary.scoredUnsupported > 0 ? ` · ${summary.scoredUnsupported} not enabled` : ''
                  }`}
                  action={<Badge tone={summary.issues > 0 ? 'warning' : data360Unavailable ? 'neutral' : 'success'} dot className="shrink-0">
                    {summary.label} · {summary.score}%
                  </Badge>}
                />
                {data360Unavailable ? (
                  <div className="mb-3 flex items-start gap-2 rounded-lg border border-line bg-surface-alt px-3 py-2.5 text-sm text-ink-soft" role="status">
                    <Icon name="info" size={16} className="mt-0.5 shrink-0 text-brand" />
                    <span>Data 360 is not enabled for this user or org. Ask an administrator to enable it, then refresh the inventory.</span>
                  </div>
                ) : null}
                <div className="space-y-2">
                  {inventory.capabilities.map((capability) => (
                    <div
                      key={capability.family}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-surface-alt px-3 py-2.5"
                    >
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-ink">{humanize(capability.family)}</p>
                        <p className="truncate text-xs text-ink-soft" title={sanitizeDetail(capability.message, resourceStatusMessage(capability))}>
                          {resourceStatusMessage(capability)}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-3">
                        <span className="text-xs tabular-nums text-ink-faint">{capability.itemCount ?? 0} items</span>
                        <Badge tone={statusTone(capability.status)}>{humanize(capability.status)}</Badge>
                      </div>
                    </div>
                  ))}
                </div>
              </Panel>

              <Panel className="min-w-0">
                <SectionHeading
                  title="Needs attention"
                  description={attentionWarnings.length === 0
                    ? data360Unavailable ? 'No actionable gaps.' : 'No gaps reported during discovery.'
                    : `${attentionWarnings.length} items to review.`}
                />
                {attentionWarnings.length === 0 ? (
                  <div className={`flex items-start gap-3 rounded-lg border px-4 py-3 text-sm ${
                    data360Unavailable
                      ? 'border-line bg-surface-alt text-ink-soft'
                      : 'border-success/20 bg-success-soft text-success'
                  }`}>
                    <Icon name={data360Unavailable ? 'info' : 'check'} size={17} />
                    <span>
                      {data360Unavailable
                        ? 'No family reported a warning. Unavailable families are listed in Discovery health; no retry is needed.'
                        : 'Nothing needs attention. All requested metadata families were retrieved.'}
                    </span>
                  </div>
                ) : (
                  <ul className="space-y-2.5">
                    {attentionWarnings.map((warning, index) => (
                      <li key={`${warning.family}-${warning.code}-${index}`} className="rounded-lg border border-line bg-surface-alt px-3 py-2.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge tone={warning.severity === 'error' ? 'danger' : warning.severity === 'warning' ? 'warning' : 'neutral'}>
                            {humanize(warning.family)}
                          </Badge>
                          <span className="text-xs text-ink-faint">{humanize(warning.code)}</span>
                        </div>
                        <p className="mt-1.5 break-words text-sm text-ink-soft">{warning.message}</p>
                      </li>
                    ))}
                  </ul>
                )}
              </Panel>
            </div>

            <Panel>
              <SectionHeading title="Go deeper" description="Every view is backed by the same inventory snapshot." />
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {quickLinks.map((link) => (
                  <button
                    key={link.page}
                    type="button"
                    onClick={() => onNavigate(link.page)}
                    className="flex items-center gap-3 rounded-lg border border-line-strong px-4 py-3 text-left transition-colors hover:border-brand hover:bg-surface-alt"
                  >
                    <Icon name={link.icon} size={18} className="text-brand" />
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-medium text-ink">{link.label}</span>
                      <span className="block truncate text-xs text-ink-soft">{link.description}</span>
                    </span>
                    <Icon name="arrowRight" size={15} className="text-ink-faint" />
                  </button>
                ))}
              </div>
            </Panel>
          </div>
        );
      }}
    </InventoryBoundary>
  );
}
