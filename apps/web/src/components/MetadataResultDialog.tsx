import { commandResultDetails } from '../lib/commandSearch.ts';
import type { CommandResult } from '../lib/commandSearch.ts';
import { pageHref } from '../navigation.ts';
import type { Page } from '../navigation.ts';
import { Icon } from './Icon.tsx';
import { Badge, CopyButton, DetailDrawer } from './ui/index.ts';

interface MetadataResultDialogProps {
  result: CommandResult;
  onClose: () => void;
  onNavigate?: (page: Page) => void;
}

/** Summary view for result types without a focused explorer destination (data spaces). */
export function MetadataResultDialog({ result, onClose, onNavigate }: MetadataResultDialogProps) {
  const details = commandResultDetails(result);
  const raw = JSON.stringify(result.raw, null, 2);

  return (
    <DetailDrawer
      open
      title={result.label}
      subtitle={result.apiName}
      breadcrumbs={`Search / ${result.typeLabel}`}
      headerActions={
        <>
          <CopyButton value={result.apiName} label="Copy API name" />
          <CopyButton value={raw} label="Copy metadata JSON" icon="copy" />
        </>
      }
      onClose={onClose}
    >
      <div className="space-y-5">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone="brand" dot>{result.typeLabel}</Badge>
          {result.dataSpace ? <Badge tone="neutral">Data space · {result.dataSpace}</Badge> : null}
        </div>

        {details.length > 0 ? (
          <dl className="grid gap-2.5 rounded-lg border border-line bg-surface-alt p-4 text-sm">
            {details.map((detail) => (
              <div key={detail.label} className="grid gap-0.5 sm:grid-cols-[9rem_minmax(0,1fr)] sm:gap-3">
                <dt className="text-xs font-medium text-ink-soft">{detail.label}</dt>
                <dd className="mono min-w-0 break-words text-ink">{detail.value}</dd>
              </div>
            ))}
          </dl>
        ) : null}

        <div>
          <p className="label-xs mb-2 flex items-center gap-1.5">
            <Icon name="lock" size={13} />
            Raw metadata · read-only
          </p>
          <pre className="overflow-x-auto rounded-lg border border-line bg-surface-alt p-3 text-xs text-ink-soft">{raw}</pre>
        </div>

        {result.kind === 'data-space' && onNavigate ? (
          <p>
            <a
              href={pageHref('data-spaces')}
              onClick={(event) => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                event.preventDefault();
                onClose();
                onNavigate('data-spaces');
              }}
              className="text-xs font-semibold text-brand underline underline-offset-2"
            >
              Open in Data Spaces
            </a>
          </p>
        ) : null}
        <p className="text-xs text-ink-soft">
          Summary and raw metadata are read from the current inventory snapshot.
        </p>
      </div>
    </DetailDrawer>
  );
}
