import type { ReactNode } from 'react';

interface PageIntroProps {
  title: string;
  description: string;
  actions?: ReactNode;
  meta?: ReactNode;
  /** Replaces the default bottom margin. Pass an empty string when the parent
      stack (`space-y-*`) should own the gap below the intro: any margin utility
      on this element overrides the stack's `:where()` margin-block-end
      (winner-take-all on the same side), and `mb-0` would zero the gap out
      instead of deferring to the stack. */
  className?: string;
}

export function PageIntro({ title, description, actions, meta, className }: PageIntroProps) {
  return (
    <div data-page-intro className={`${className ?? 'mb-5'} flex flex-wrap items-end justify-between gap-4`}>
      <div className="min-w-0">
        <h1 className="text-xl font-semibold tracking-tight text-ink sm:text-2xl">{title}</h1>
        <p className="mt-1 max-w-2xl text-sm text-ink-soft">{description}</p>
        {meta ? <div className="mt-3 flex flex-wrap items-center gap-2">{meta}</div> : null}
      </div>
      {actions ? <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">{actions}</div> : null}
    </div>
  );
}
