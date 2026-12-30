import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

interface ScrollFadeProps {
  children: ReactNode;
  /** Classes for the outer box, which must have a bounded height (for example `flex-1`). */
  className?: string;
  /** Classes for the scrolling area itself (padding, usually). */
  scrollClassName?: string;
}

/**
 * A scrolling area that shows a soft fade along its bottom edge while more is hidden below, so a
 * long menu on a short window never looks complete when it is not. It re-checks whenever the
 * content or the box changes size, which covers the window being resized, the text size or
 * density setting changing, and a group opening or closing, not just scrolling.
 */
export function ScrollFade({ children, className = '', scrollClassName = '' }: ScrollFadeProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const [moreBelow, setMoreBelow] = useState(false);

  const sync = useCallback(() => {
    const element = scroller.current;
    if (!element) return;
    setMoreBelow(element.scrollHeight - element.scrollTop - element.clientHeight > 4);
  }, []);

  useEffect(() => {
    const element = scroller.current;
    if (!element) return;
    let frame = 0;
    sync();
    window.addEventListener('resize', sync);
    // jsdom and very old browsers have no ResizeObserver; the resize listener still covers the window.
    // Measure on the next frame: updating state inside the observer callback itself makes the browser
    // report "ResizeObserver loop completed with undelivered notifications".
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => { frame = window.requestAnimationFrame(sync); });
    observer?.observe(element);
    if (element.firstElementChild) observer?.observe(element.firstElementChild);
    return () => {
      window.removeEventListener('resize', sync);
      window.cancelAnimationFrame(frame);
      observer?.disconnect();
    };
  }, [sync]);

  return (
    <div className={`relative min-h-0 ${className}`}>
      <div ref={scroller} onScroll={sync} className={`scroll-slim h-full overflow-y-auto ${scrollClassName}`}>
        {children}
      </div>
      {moreBelow ? <div aria-hidden="true" className="scroll-fade-bottom" /> : null}
    </div>
  );
}
