import { useSyncExternalStore } from 'react';

import type { LibraryHandoff } from '@colanode/client/services';

// Every page looks at this, so it does not bring what moves one along.

/** What cannot be changed: a page, or with an origin the whole library. */
export type Handoff = LibraryHandoff & { origin?: string | null };
type Waiting = ReadonlyMap<string, Handoff>;

/** Stands for every page of a library that is moved as a whole. */
export const WHOLE_WORKSPACE = 'workspace';

let waiting: Waiting = new Map();
/** Whether the library as a whole is to be moved, however far that has come. */
let isAsked = false;
const listeners = new Set<() => void>();

export const publishHandoffs = (
  handoffs: readonly Handoff[],
  asked = isAsked
) => {
  const same =
    asked === isAsked &&
    handoffs.length === waiting.size &&
    handoffs.every(
      ({ nodeId, id, origin }) =>
        waiting.get(nodeId)?.id === id && waiting.get(nodeId)?.origin === origin
    );
  if (same) return;
  isAsked = asked;
  waiting = new Map(handoffs.map((handoff) => [handoff.nodeId, handoff]));
  listeners.forEach((listener) => listener());
};

/** Those that cannot be changed now. */
export const listHandoffs = (): Handoff[] => [...waiting.values()];

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** The pages of a library that are on their way to a server, by their id. */
export const useHandoffs = (): Waiting =>
  useSyncExternalStore(subscribe, () => waiting);

/** Whether there is anything the other app may answer. */
export const useIsMoving = (): boolean =>
  useSyncExternalStore(subscribe, () => isAsked || waiting.size > 0);
