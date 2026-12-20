import { useEffect, useRef } from 'react';

// How long the person waited between opening a row and seeing what is in it.
// Only the wait and the number of rows are recorded, never which rows.
export const useSidebarExpandSpan = (
  open: boolean,
  loading: boolean,
  rows: number
) => {
  const openedAt = useRef<number | null>(null);

  useEffect(() => {
    if (!open) {
      openedAt.current = null;
      return;
    }
    if (openedAt.current === null) {
      openedAt.current = performance.now();
    }
    if (loading) return;
    const startedAt = openedAt.current;
    openedAt.current = Number.POSITIVE_INFINITY;
    if (!Number.isFinite(startedAt)) return;
    window.colanode?.recordRenderSpan?.('sidebar-expand', {
      durationMs: performance.now() - startedAt,
      rows,
    });
  }, [open, loading, rows]);
};
