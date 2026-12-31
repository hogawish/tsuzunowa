import type { NodeUpdateMutationInput } from '@colanode/client/mutations';
import { onLeaving } from '@colanode/ui/lib/leaving';

const PREFIX = 'left-change:';
// A page that is only in the background ends its writes by itself.
const OTHER_PAGE_WAIT = 2000;

let count = 0;

/** This page's store, unless the browser does not give it one. */
const withStore = <T>(use: (store: Storage) => T): T | undefined => {
  try {
    return use(window.localStorage);
  } catch {
    return undefined;
  }
};

/**
 * Notes a write that is under way when the page goes away. The browser can stop
 * the page and its database in the middle of it, and only this kind of store is
 * written at once.
 */
export const noteWhenLeaving = (input: NodeUpdateMutationInput) => {
  const key = `${PREFIX}${Date.now()}:${String(++count).padStart(6, '0')}`;
  // The same write, in case it was not made.
  let again: NodeUpdateMutationInput | undefined;
  const stopWatching = onLeaving(() => {
    again ??= { ...input, unlessChangedSince: new Date().toISOString() };
    withStore((store) => store.setItem(key, JSON.stringify(again)));
  });
  return {
    getAgain: () => again,
    forget: () => {
      stopWatching();
      if (again) withStore((store) => store.removeItem(key));
    },
  };
};

const makeUp = async () => {
  const keys =
    withStore((store) =>
      Object.keys(store).filter((key) => key.startsWith(PREFIX))
    ) ?? [];
  for (const key of keys.sort()) {
    const text = withStore((store) => store.getItem(key));
    if (!text) continue;
    try {
      await window.colanode.executeMutation(
        JSON.parse(text) as NodeUpdateMutationInput
      );
    } catch (error) {
      // No answer: the next page tries again. What cannot be read never works.
      if (!(error instanceof SyntaxError)) return;
    }
    withStore((store) => store.removeItem(key));
  }
};

/** Makes the writes that a page could not end, now and while this one is open. */
export const makeUpLeftChanges = () => {
  const onStorage = ({ key, newValue }: StorageEvent) => {
    if (key?.startsWith(PREFIX) && newValue)
      setTimeout(() => void makeUp(), OTHER_PAGE_WAIT);
  };
  window.addEventListener('storage', onStorage);
  void makeUp();
  return () => window.removeEventListener('storage', onStorage);
};
