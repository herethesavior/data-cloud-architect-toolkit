import type { ReactNode } from 'react';
import { Icon } from './Icon.tsx';
import type { IconName } from './Icon.tsx';
import { Button } from './ui/index.ts';

interface LoadingStateProps {
  label?: string;
  action?: ReactNode;
}

export function LoadingState({ label = 'Loading...', action }: LoadingStateProps) {
  return (
    <div className="panel flex flex-col gap-3 px-6 py-9" role="status" aria-live="polite" aria-busy="true">
      <div className="flex items-center gap-2 text-sm text-ink-soft">
        <span aria-hidden="true" className="loading-dot size-2 rounded-full bg-brand" />
        <span>{label}</span>
      </div>
      <div aria-hidden="true" className="space-y-2">
        <div className="skeleton h-3 w-3/4 rounded" />
        <div className="skeleton h-3 w-full rounded" />
        <div className="skeleton h-3 w-5/6 rounded" />
      </div>
      {action ? <div className="mt-1 flex flex-wrap justify-center gap-2">{action}</div> : null}
    </div>
  );
}

/**
 * The small version of {@link LoadingState}: one line with the same moving dot, for a part of a page
 * (a drawer tab, one section) that is loading while the rest is already usable. Same look and the
 * same announcement as the full state, so loading never reads three different ways.
 */
export function InlineLoading({ label, className = '' }: { label: string; className?: string }) {
  return (
    <p role="status" aria-live="polite" className={`flex items-center gap-2 text-sm text-ink-soft ${className}`.trim()}>
      <span aria-hidden="true" className="loading-dot size-2 shrink-0 rounded-full bg-brand" />
      <span>{label}</span>
    </p>
  );
}

interface EmptyStateProps {
  title: string;
  description: string;
  icon?: IconName;
  action?: ReactNode;
  /** Render the title as a real heading when this state is the whole page. */
  titleLevel?: 1 | 2;
}

export function EmptyState({ title, description, icon = 'database', action, titleLevel }: EmptyStateProps) {
  const TitleTag = titleLevel === 1 ? 'h1' : titleLevel === 2 ? 'h2' : 'p';
  return (
    <div className="panel flex flex-col items-center gap-2 border-dashed px-6 py-12 text-center">
      <span className="grid size-10 place-items-center rounded-full bg-surface-alt text-ink-faint">
        <Icon name={icon} size={20} />
      </span>
      <TitleTag className="font-semibold text-ink">{title}</TitleTag>
      <p className="max-w-md text-sm text-ink-soft">{description}</p>
      {action ? (
        <div
          className="mt-3"
          onClickCapture={(event) => {
            // Filter-lifting actions (clear / show all / reset) unmount
            // themselves on success; without this, keyboard focus falls to
            // <body>. Move it to the page search field the filters belong to.
            const button = (event.target as HTMLElement).closest('button');
            if (!button || !/clear|show all|reset/i.test(button.textContent ?? '')) return;
            document.querySelector<HTMLElement>(
              'main input[type="search"], main input[aria-label="API name pattern"], main input[aria-label*="Find"]',
            )?.focus();
          }}
        >
          {action}
        </div>
      ) : null}
    </div>
  );
}

interface ErrorStateProps {
  message: string;
  hint?: string;
  onRetry?: () => void;
  title?: string;
  retryLabel?: string;
  secondary?: ReactNode;
  /** Render the title as a real heading when this state is the whole page. */
  titleLevel?: 1 | 2;
}

export function ErrorState({
  message,
  hint,
  onRetry,
  title = 'Something went wrong',
  retryLabel = 'Try again',
  secondary,
  titleLevel,
}: ErrorStateProps) {
  const TitleTag = titleLevel === 1 ? 'h1' : titleLevel === 2 ? 'h2' : 'p';
  return (
    <div className="rounded-xl border border-danger/20 bg-danger-soft p-5" role="alert">
      <div className="flex items-start gap-3">
        <Icon name="warning" className="mt-0.5 text-danger" />
        <div>
          <TitleTag className="font-semibold text-danger">{title}</TitleTag>
          <p className="mt-1 text-sm text-danger">{message}</p>
          {hint ? <p className="mt-1 text-sm text-danger">{hint}</p> : null}
          {onRetry || secondary ? (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              {onRetry ? (
                <Button variant="secondary" onClick={onRetry}>
                  {retryLabel}
                </Button>
              ) : null}
              {secondary}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
