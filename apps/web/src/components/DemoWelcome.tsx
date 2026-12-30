import { useState } from 'react';
import { getDemoWelcomeDismissed, setDemoWelcomeDismissed } from '../lib/preferences.ts';
import { Icon } from './Icon.tsx';
import { Button } from './ui/index.ts';

interface DemoWelcomeProps {
  onConnect: () => void;
  onTour: () => void;
}

/**
 * The first thing a new visitor sees is sample data. Say so in plain words and show the next step,
 * instead of leaving it to a small badge in the corner. Once dismissed it stays dismissed.
 */
export function DemoWelcome({ onConnect, onTour }: DemoWelcomeProps) {
  const [dismissed, setDismissed] = useState(getDemoWelcomeDismissed);
  if (dismissed) return null;

  return (
    <section
      aria-label="About the sample data"
      className="flex flex-wrap items-start gap-x-4 gap-y-3 rounded-xl border border-warning/25 bg-warning-soft px-4 py-3.5 sm:px-5"
    >
      <span aria-hidden="true" className="grid size-8 shrink-0 place-items-center rounded-lg bg-surface text-warning"><Icon name="info" size={16} /></span>
      <div className="min-w-0 flex-1 basis-72">
        <h2 className="text-sm font-semibold text-ink">You are looking at sample data</h2>
        <p className="mt-0.5 text-sm text-ink-soft">
          Everything on this page is a made-up example, so you can explore safely. Nothing comes from your Salesforce org yet. Connect an org to see your own Data 360 model.
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button variant="primary" onClick={onConnect} icon={<Icon name="plug" size={15} />}>Connect your org</Button>
          <Button variant="secondary" onClick={onTour}>Take the five-minute tour</Button>
        </div>
      </div>
      <button
        type="button"
        aria-label="Dismiss this message"
        title="Dismiss"
        className="grid size-9 shrink-0 place-items-center rounded-full text-ink-soft transition-colors hover:bg-surface hover:text-ink"
        onClick={() => {
          setDemoWelcomeDismissed(true);
          setDismissed(true);
        }}
      >
        <Icon name="close" size={14} />
      </button>
    </section>
  );
}
