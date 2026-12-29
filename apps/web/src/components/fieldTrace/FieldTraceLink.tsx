import type { MouseEvent } from 'react';
import { pagePath } from '../../navigation.ts';
import type { Page } from '../../navigation.ts';

export function fieldTraceHref(object: string, field: string, direction: 'upstream' | 'downstream' | 'both' = 'upstream'): string {
  const params = new URLSearchParams({ object, field });
  if (direction !== 'upstream') params.set('dir', direction);
  return `${pagePath('field-trace')}?${params.toString()}`;
}

interface FieldTraceLinkProps {
  object: string;
  field: string;
  direction?: 'upstream' | 'downstream' | 'both';
  onNavigate?: (page: Page) => void;
  label?: string;
  className?: string;
}

/** In-app link that opens Field Trace for one field; a plain link when navigation is unavailable. */
export function FieldTraceLink({
  object,
  field,
  direction = 'upstream',
  onNavigate,
  label = 'Trace field',
  className = 'text-xs font-semibold text-brand underline underline-offset-2',
}: FieldTraceLinkProps) {
  const href = fieldTraceHref(object, field, direction);
  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!onNavigate) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    window.history.pushState(null, '', href);
    onNavigate('field-trace');
  };
  return (
    <a href={href} onClick={onClick} className={className} aria-label={`${label}: ${object}.${field}`}>
      {label}
    </a>
  );
}
