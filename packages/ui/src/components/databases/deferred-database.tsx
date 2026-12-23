import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { useInView } from 'react-intersection-observer';

import { DatabaseFrame } from '@colanode/ui/components/databases/database-frame';
import { useContainer } from '@colanode/ui/contexts/container';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { deferLoad } from '@colanode/ui/lib/deferred-loads';

// Start a little before the table scrolls into view.
const NEAR_PX = 200;

/**
 * Loads an embedded database at once when it is on screen, and after the ones
 * that are when it is not. A page can hold a dozen tables; drawing them all
 * together made the one being looked at wait for the rest.
 */
export const DeferredDatabase = ({
  children,
  wrap,
}: {
  children: ReactNode;
  wrap: (frame: ReactNode) => ReactNode;
}) => {
  const { collections } = useWorkspace();
  const { scrollViewportRef } = useContainer();
  const [loaded, setLoaded] = useState(false);
  const frame = useRef<HTMLDivElement>(null);
  const { ref } = useInView({
    root: scrollViewportRef?.current ?? null,
    rootMargin: `${NEAR_PX}px 0px`,
    skip: loaded,
    onChange: (inView) => {
      if (inView) setLoaded(true);
    },
  });

  const distance = useCallback(() => {
    const box = frame.current?.getBoundingClientRect();
    // Nothing is laid out inside a closed toggle.
    if (!box || box.height === 0) return Infinity;
    const view = scrollViewportRef?.current?.getBoundingClientRect();
    return Math.max(
      box.top - (view?.bottom ?? window.innerHeight),
      (view?.top ?? 0) - box.bottom,
      0
    );
  }, [scrollViewportRef]);

  // Measured before the first paint, so a database already on screen does not
  // spend a frame waiting for the observer to say so.
  useLayoutEffect(() => {
    if (distance() < NEAR_PX) setLoaded(true);
  }, [distance]);

  useEffect(() => {
    if (loaded) return;
    return deferLoad({
      load: () => setLoaded(true),
      isBusy: () => collections.nodes.isLoadingSubset,
      distance,
    });
  }, [loaded, collections.nodes, distance]);

  if (loaded) return children;

  return wrap(
    <div ref={ref}>
      <div ref={frame}>
        <DatabaseFrame />
      </div>
    </div>
  );
};
