import type { RefreshProposal } from '../../lib/ask/refreshPlan.ts';
import { Icon } from '../Icon.tsx';
import { Button } from '../ui/index.ts';

export type RefreshCardState = 'offered' | 'running' | 'done' | 'error';

interface RefreshProposalCardProps {
  proposal: RefreshProposal;
  state: RefreshCardState;
  /** The page's own message when the refresh failed. */
  error?: string;
  onConfirm: () => void;
  onDismiss: () => void;
  onStop: () => void;
}

/**
 * A refresh the assistant offered, or the person typed. It is drawn by the page, not written by the
 * model, and only the click on "Refresh now" runs it: approval sits outside anything the model could
 * be talked into. It says what will reload (including what reloads along with it) before it asks.
 */
export function RefreshProposalCard({ proposal, state, error, onConfirm, onDismiss, onStop }: RefreshProposalCardProps) {
  return (
    <section
      aria-label="Refresh offer"
      className="mt-3 rounded-lg border border-brand/25 bg-brand-soft/40 px-3.5 py-3"
      data-testid="ask-refresh-offer"
    >
      <div className="flex items-start gap-2.5">
        <Icon name="refresh" size={16} className={`mt-0.5 text-brand ${state === 'running' ? 'animate-spin' : ''}`} />
        <div className="min-w-0 flex-1 text-sm">
          <p className="font-medium text-ink">
            {state === 'done' ? `Refreshed ${proposal.asked}` : state === 'running' ? `Refreshing ${proposal.asked}…` : `Refresh ${proposal.asked}?`}
          </p>
          {proposal.reason && state === 'offered' ? <p className="mt-0.5 text-xs text-ink-soft">{proposal.reason}</p> : null}

          {state === 'offered' || state === 'error' ? (
            <p className="mt-1 text-xs text-ink-soft">
              {proposal.everything
                ? 'This reloads the whole inventory from your org.'
                : `This reloads ${proposal.asked}${proposal.alsoReloads.length > 0 ? `, and ${proposal.alsoReloads[0]} with them so they stay in step` : ''}, from your org.`}
              {' '}It can take a minute or more. What you see now stays on screen until the new data arrives, and nothing in Salesforce is changed.
            </p>
          ) : null}
          {state === 'running' ? (
            <p className="mt-1 text-xs text-ink-soft" role="status">Reading from your org. You can keep using DCAT while it runs.</p>
          ) : null}
          {state === 'done' ? (
            <p className="mt-1 text-xs text-ink-soft" role="status">The new data is in. Ask your question again to use it.</p>
          ) : null}
          {state === 'error' ? (
            <p className="mt-1 text-xs text-danger" role="alert">{error || 'The refresh did not finish.'}</p>
          ) : null}

          <div className="mt-2.5 flex flex-wrap gap-2">
            {state === 'offered' || state === 'error' ? (
              <>
                <Button variant="primary" className="px-3 py-1.5 text-xs" onClick={onConfirm}>{state === 'error' ? 'Try again' : 'Refresh now'}</Button>
                <Button variant="quiet" className="px-3 py-1.5 text-xs" onClick={onDismiss}>Not now</Button>
              </>
            ) : null}
            {state === 'running' ? <Button variant="secondary" className="px-3 py-1.5 text-xs" onClick={onStop}>Stop</Button> : null}
            {state === 'done' ? <Button variant="quiet" className="px-3 py-1.5 text-xs" onClick={onDismiss}>Dismiss</Button> : null}
          </div>
        </div>
      </div>
    </section>
  );
}
