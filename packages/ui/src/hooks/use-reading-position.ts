import { useElementScrollRestoration, useRouter } from '@tanstack/react-router';
import { type RefObject, useLayoutEffect, useState } from 'react';

import { readBlockHash } from '@colanode/ui/lib/block-links';

const SETTLED_AFTER_MS = 1000;
const GIVE_UP_AFTER_MS = 10_000;
const READER_ACTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;

/**
 * Puts a page back where it was being read when Back, Forward or a reload
 * returns to it.
 *
 * The router remembers where every element was scrolled to, but restores it
 * once, as soon as the route has rendered. The body of a page is read after
 * that, so there was nothing to scroll yet and the page stayed at its top.
 * This holds the remembered place while the body arrives and grows, and lets
 * go as soon as the reader does anything.
 *
 * Give `scrollId` to the scrolling element. `returning` says that the page has
 * a place to go back to, so nothing else should decide where it starts.
 */
export const useReadingPosition = (
  viewportRef: RefObject<HTMLElement>,
  enabled = true
) => {
  const router = useRouter();
  // The address of the page itself, without a dialog that is open over it.
  // More than one tab can be mounted on desktop, so a fixed name would not do.
  const [scrollId] = useState(
    () =>
      `page:${router.latestLocation.pathname.replace(/\/modal\/[^/]*$/, '')}`
  );
  const saved = useElementScrollRestoration({ id: scrollId });
  // A link to a block says where to go by itself.
  const [target] = useState(() => {
    const { maskedLocation, hash } = router.latestLocation;
    return !enabled || readBlockHash(maskedLocation?.hash || hash)
      ? 0
      : (saved?.scrollY ?? 0);
  });

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || target <= 0) return;

    const started = performance.now();
    let changed = started;
    let height = -1;
    let frame = 0;
    // The element inside does not grow with the page, it overflows, so there
    // is no size to observe. Look at what can be scrolled instead.
    const hold = () => {
      const now = performance.now();
      if (viewport.scrollHeight !== height) {
        height = viewport.scrollHeight;
        changed = now;
      }
      if (Math.abs(viewport.scrollTop - target) > 1)
        viewport.scrollTop = target;
      const arrived = Math.abs(viewport.scrollTop - target) <= 1;
      if (
        now - started < GIVE_UP_AFTER_MS &&
        !(arrived && now - changed >= SETTLED_AFTER_MS)
      )
        frame = requestAnimationFrame(hold);
    };
    const letGo = () => {
      cancelAnimationFrame(frame);
      for (const type of READER_ACTS)
        window.removeEventListener(type, letGo, true);
    };
    for (const type of READER_ACTS)
      window.addEventListener(type, letGo, { capture: true, passive: true });
    hold();
    return letGo;
  }, [viewportRef, target]);

  return { scrollId: enabled ? scrollId : undefined, returning: target > 0 };
};
