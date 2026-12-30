import { useEffect, useRef, type FocusEvent, type MouseEvent } from 'react';
import { Toaster as Sonner, ToasterProps } from 'sonner';

import { useTheme } from '@colanode/ui/contexts/theme';

/** A click on a notice is no reason to stop typing where the caret is. */
const keepFocus = (event: MouseEvent) => {
  if ((event.target as Element).closest('button')) event.preventDefault();
};

/**
 * The library sends the focus back to where it was before the notices, also
 * when the person has just moved it somewhere else.
 */
const letFocusGo = ({ currentTarget, relatedTarget }: FocusEvent) => {
  if (
    relatedTarget instanceof HTMLElement &&
    !currentTarget.contains(relatedTarget)
  )
    relatedTarget.focus({ preventScroll: true });
};

const Toaster = ({ ...props }: ToasterProps) => {
  const theme = useTheme();
  const container = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // A notice that closes takes the focus with it, if a button of it has it.
    // Leaving that button makes the library send the focus back.
    const observer = new MutationObserver(() => {
      const focused = document.activeElement;
      if (
        focused instanceof HTMLElement &&
        container.current?.contains(focused) &&
        focused.closest('[data-sonner-toast][data-removed="true"]')
      )
        focused.blur();
    });
    observer.observe(container.current!, {
      subtree: true,
      attributeFilter: ['data-removed'],
    });
    return () => observer.disconnect();
  }, []);

  return (
    <div
      ref={container}
      className="contents"
      onMouseDown={keepFocus}
      onBlur={letFocusGo}
    >
      <Sonner
        theme={theme.mode}
        className="toaster group"
        style={
          {
            '--normal-bg': 'var(--popover)',
            '--normal-text': 'var(--popover-foreground)',
            '--normal-border': 'var(--border)',
          } as React.CSSProperties
        }
        {...props}
      />
    </div>
  );
};

export { Toaster };
