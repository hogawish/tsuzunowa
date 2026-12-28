import { useEffect, useRef, useState } from 'react';

import type { QueryInput, QueryMap } from '@colanode/client/queries';
import type { Event } from '@colanode/client/types';
import { createRefresher } from '@colanode/ui/lib/refresher';

type State<T> = { key: string; data?: T; isError: boolean };

/**
 * Reads from the local database, and again some time after a change that
 * matters. `key` names everything the answer depends on: data read for another
 * key is not returned. A new `version` under the same key reads again, and
 * keeps the answer there is until then.
 */
export const useRefreshedQuery = <T extends QueryInput>(
  input: T | undefined,
  key: string,
  isRelevant: (event: Event) => boolean,
  version: unknown = key,
  /** Gets each answer before it is returned to be shown. */
  onRead?: (data: QueryMap[T['type']]['output']) => void
) => {
  type Output = QueryMap[T['type']]['output'];
  const [state, setState] = useState<State<Output>>();
  const latest = useRef({ input, isRelevant, onRead });
  latest.current = { input, isRelevant, onRead };
  const enabled = input !== undefined;

  useEffect(() => {
    if (!enabled) {
      // It can be disabled and later asked with the same key. The old answer
      // is not kept up to date in between.
      setState(undefined);
      return;
    }
    let stopped = false;
    const refresher = createRefresher(async () => {
      try {
        const data = (await window.colanode.executeQuery(
          latest.current.input as T
        )) as Output;
        if (stopped) return;
        latest.current.onRead?.(data);
        setState({ key, data, isError: false });
      } catch {
        if (!stopped) setState({ key, isError: true });
      }
    });
    const listener = window.eventBus.subscribe((event) => {
      if (latest.current.isRelevant(event)) refresher.schedule();
    });
    refresher.run();
    return () => {
      stopped = true;
      refresher.stop();
      window.eventBus.unsubscribe(listener);
    };
  }, [enabled, key, version]);

  const current = state?.key === key ? state : undefined;
  return {
    data: current?.data,
    isPending: !current,
    isFetching: !current,
    isError: current?.isError ?? false,
  };
};
