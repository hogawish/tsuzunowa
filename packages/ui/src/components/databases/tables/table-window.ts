import { useVirtualizer } from '@tanstack/react-virtual';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';

import { TABLE_ROW_HEIGHT } from '@colanode/ui/components/databases/database-frame';
import { tableExports } from '@colanode/ui/lib/table-export';

import { tableRange } from './table-range';

const readWindow = () => ({
  width: window.innerWidth,
  // A window without a height still holds rows.
  height: Math.max(1, window.innerHeight),
});

export function useTableWindow(records: readonly { id: string }[]) {
  const body = useRef<HTMLDivElement>(null);
  const [focus, setFocus] = useState<string>();
  const [drag, setDrag] = useState<string>();
  const enabled = records.length > 100;
  const [copyFrom, setCopyFrom] = useState<number>();
  // A table that grows past the limit does not know yet what is on the screen.
  // Until it does, every row that was there stays: taking one away ends what
  // is being typed in it.
  const [isPlaced, setIsPlaced] = useState(enabled);
  const whole = useRef(records);
  if (!enabled) whole.current = records;
  const pinned = useMemo(
    () =>
      [focus, drag].map((id) =>
        id ? records.findIndex((row) => row.id === id) : -1
      ),
    [records, focus, drag]
  );
  useEffect(() => {
    const element = body.current;
    if (!enabled || !element) return;
    tableExports.set(element, async function* () {
      try {
        for (let start = 0; start < records.length; start += 50) {
          flushSync(() => setCopyFrom(start));
          const rows = new Map(
            Array.from(element.children, (child) => [
              child.getAttribute('data-window-row'),
              child,
            ])
          );
          for (const record of records.slice(start, start + 50)) {
            const row = rows.get(record.id);
            if (!(row instanceof HTMLElement))
              throw new Error('The table changed. Try exporting again.');
            yield row;
          }
        }
      } finally {
        setCopyFrom(undefined);
      }
    });
    return () => {
      tableExports.delete(element);
    };
  }, [enabled, records]);
  useEffect(() => {
    const element = body.current;
    if (!element) return;
    const id = (target: EventTarget | null) =>
      target instanceof Element
        ? target.closest<HTMLElement>('[data-window-row]')?.dataset.windowRow
        : undefined;
    const onFocus = (event: FocusEvent) => setFocus(id(event.target));
    const onDrag = (event: DragEvent) => setDrag(id(event.target));
    const clear = () => setDrag(undefined);
    element.addEventListener('focusin', onFocus);
    element.addEventListener('dragstart', onDrag);
    document.addEventListener('dragend', clear);
    return () => {
      element.removeEventListener('focusin', onFocus);
      element.removeEventListener('dragstart', onDrag);
      document.removeEventListener('dragend', clear);
    };
  }, []);
  const getItemKey = useCallback(
    (index: number) => records[index]!.id,
    [records]
  );
  const virtual = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    enabled,
    count: records.length,
    getScrollElement: () => body.current,
    getItemKey,
    estimateSize: () => TABLE_ROW_HEIGHT,
    overscan: 10,
    // Without a size the first paint would have no rows at all.
    initialRect: readWindow(),
    rangeExtractor: (range) => {
      const indexes = tableRange(range, pinned);
      if (copyFrom === undefined && isPlaced) return indexes;
      const both = new Set(indexes);
      if (!isPlaced) {
        const kept = new Set(whole.current.map(({ id }) => id));
        records.forEach(({ id }, i) => kept.has(id) && both.add(i));
      }
      if (copyFrom !== undefined)
        for (let i = copyFrom; i < Math.min(copyFrom + 50, range.count); i++)
          both.add(i);
      return [...both].sort((a, b) => a - b);
    },
    // Embedded tables scroll with the surrounding page. Measure relative
    // to the window, including changes in the height of content above us.
    observeElementRect: (_, notify) => {
      const resize = () => notify(readWindow());
      resize();
      window.addEventListener('resize', resize);
      return () => window.removeEventListener('resize', resize);
    },
    observeElementOffset: (_, notify) => {
      const element = body.current!;
      const update = () =>
        notify(Math.max(0, -element.getBoundingClientRect().top), false);
      const observer = new ResizeObserver(update);
      for (
        let parent: HTMLElement | null = element;
        parent;
        parent = parent.parentElement
      )
        observer.observe(parent);
      update();
      window.addEventListener('scroll', update, true);
      return () => {
        observer.disconnect();
        window.removeEventListener('scroll', update, true);
      };
    },
    // The browser anchors normal-flow rows in the surrounding scroll area.
    scrollToFn: () => {},
  });
  // After the effect of the virtualizer, which reads the place on the screen.
  useLayoutEffect(() => setIsPlaced(enabled), [enabled]);
  const items = enabled ? virtual.getVirtualItems() : [];
  let end = 0;
  const rows = enabled
    ? items.map((item) => {
        const gap = item.start - end;
        end = item.end;
        return { index: item.index, gap };
      })
    : records.map((_, index) => ({ index, gap: 0 }));
  return {
    body,
    rows,
    bottom: enabled ? virtual.getTotalSize() - end : 0,
    measure: enabled ? virtual.measureElement : undefined,
  };
}
