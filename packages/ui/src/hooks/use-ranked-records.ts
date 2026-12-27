import { useEffect, useRef, useState } from 'react';

import type { RankedRecordsQueryInput } from '@colanode/client/queries';
import type { LocalRecordNode } from '@colanode/client/types';

type State = {
  key: string;
  data: LocalRecordNode[];
  isError: boolean;
};

// A ranked window is fetched from the local database. Coalesce input changes
// during synchronization instead of re-running a sort for every arriving row.
export function useRankedRecords(
  input: RankedRecordsQueryInput | undefined,
  key: string,
  onRead?: (rows: LocalRecordNode[]) => void
) {
  const read = useRef(onRead);
  read.current = onRead;
  const [state, setState] = useState<State>();
  useEffect(() => {
    if (!input) {
      // An ordered tail can be disabled and later requested with the same
      // key. Its old rows are no longer live while unsubscribed.
      setState(undefined);
      return;
    }
    let cancelled = false;
    let running = false;
    let dirty = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      if (cancelled || running) return;
      running = true;
      dirty = false;
      try {
        const data = await window.colanode.executeQuery(input);
        if (cancelled) return;
        read.current?.(data);
        setState({ key, data, isError: false });
      } catch {
        if (!cancelled) setState({ key, data: [], isError: true });
      } finally {
        running = false;
        if (dirty && !cancelled) schedule();
      }
    };
    // Throttle continuously arriving rows as well as bursts.
    const schedule = () => {
      dirty = true;
      if (running || timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        void refresh();
      }, 80);
    };
    const listener = window.eventBus.subscribe((event) => {
      if (!('workspace' in event) || event.workspace.userId !== input.userId)
        return;
      if (
        ((event.type === 'node.created' ||
          event.type === 'node.updated' ||
          event.type === 'node.deleted') &&
          ((event.node.type === 'record' &&
            event.node.databaseId === input.databaseId) ||
            event.node.id === input.databaseId)) ||
        event.type === 'document.updated' ||
        event.type === 'record.activity.updated' ||
        event.type === 'document.deleted' ||
        event.type === 'workspace.deleted'
      )
        schedule();
    });
    void refresh();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
      window.eventBus.unsubscribe(listener);
    };
  }, [input, key]);
  const current = state?.key === key ? state : undefined;
  return {
    data: current?.data ?? [],
    isReady: !!current && !current.isError,
    isLoading: !current,
    isError: current?.isError ?? false,
  };
}
