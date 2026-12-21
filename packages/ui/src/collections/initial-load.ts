import type { SyncConfig } from '@tanstack/react-db';
import { toast } from 'sonner';

import type { Event } from '@colanode/client/types';

// Each of these lists is read once when the app opens, and the screen waits
// for every one of them before it draws anything. A read that fails without
// saying so therefore does not lose one list -- it holds the whole app.
//
// Short waits between tries: the read is local, so a failure is usually a
// database that is busy or briefly unavailable rather than a network away.
const INITIAL_LOAD_RETRIES = [200, 600, 1_500];

// One message, however many lists failed. Six separate ones would say the
// same thing six times, and the person can only do one thing about it.
const TOAST_ID = 'collection-initial-load';

const outstanding = new Map<() => void, boolean>();
const listeners = new Set<() => void>();

export const subscribeInitialLoadState = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const hasCriticalInitialLoadFailure = () =>
  [...outstanding.values()].some(Boolean);

const notify = () => {
  for (const listener of listeners) listener();
};

const clearFailure = (retry: () => void) => {
  if (!outstanding.delete(retry)) return;
  notify();
  if (outstanding.size === 0) toast.dismiss(TOAST_ID);
};

export const retryInitialLoads = () => {
  for (const retry of outstanding.keys()) retry();
};

const announce = () => {
  toast.error('Could not read everything stored on this device.', {
    id: TOAST_ID,
    description: 'Some of what you see may be missing.',
    action: {
      label: 'Try again',
      onClick: retryInitialLoads,
    },
    duration: Infinity,
  });
};

export type InitialLoad = {
  cancel: () => void;
};

/**
 * Reads one list, retrying a few times, and releases the screen either way.
 *
 * Releasing it on failure is the point: an unread list and an empty one look
 * the same once the waiting stops, so the failure is said out loud instead.
 */
export const startInitialLoad = <T>(options: {
  subject: string;
  critical: boolean;
  read: () => Promise<T>;
  apply: (value: T) => void;
  markReady: () => void;
}): InitialLoad => {
  let loaded = false;
  let abandoned = false;
  let loading = false;
  let released = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  // The screen is let go exactly once, whether the read worked or not.
  const release = () => {
    if (released) return;
    released = true;
    options.markReady();
  };
  const retry = () => void attempt(0);

  const attempt = async (index = 0): Promise<void> => {
    if (loaded || abandoned || loading || retryTimer !== undefined) return;

    loading = true;
    try {
      const value = await options.read();

      // The answer may arrive after the collection was torn down, or after
      // another try already delivered one. Either way it is not written twice.
      if (loaded || abandoned) return;

      options.apply(value);
      loaded = true;
      clearFailure(retry);
      release();
    } catch (error) {
      if (loaded || abandoned) return;

      if (index < INITIAL_LOAD_RETRIES.length) {
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          void attempt(index + 1);
        }, INITIAL_LOAD_RETRIES[index]);
        return;
      }

      console.error(`Could not read ${options.subject}.`, error);
      outstanding.set(retry, options.critical);
      notify();
      announce();
      release();
    } finally {
      loading = false;
    }
  };

  void attempt();

  return {
    cancel: () => {
      abandoned = true;
      clearFailure(retry);
      clearTimeout(retryTimer);
      retryTimer = undefined;
    },
  };
};

// All startup lists receive live events from the database owner. Buffer them
// while reading, then reconcile a successful snapshot with those events.
// A degraded list can still receive events while its read is being retried.
export const initialListSync =
  <T extends object>(options: {
    subject: string;
    critical: boolean;
    read: () => Promise<T[]>;
    key: (item: T) => string;
    event: (event: Event) => { item: T; deleted?: boolean } | undefined;
  }): SyncConfig<T, string>['sync'] =>
  ({ begin, write, commit, markReady, collection }) => {
    let loaded = false;
    let released = false;
    const pending = new Map<string, { item: T; deleted?: boolean }>();

    const upsert = (item: T) => {
      write({
        type: collection.has(options.key(item)) ? 'update' : 'insert',
        value: item,
      });
    };
    const applyEvent = (change: { item: T; deleted?: boolean }) => {
      if (change.deleted) {
        if (collection.has(options.key(change.item))) {
          write({ type: 'delete', value: change.item });
        }
      } else {
        upsert(change.item);
      }
    };
    const subscriptionId = window.eventBus.subscribe((event) => {
      const change = options.event(event);
      if (!change) return;
      if (!loaded) pending.set(options.key(change.item), change);
      if (released) {
        begin();
        applyEvent(change);
        commit();
      }
    });

    const load = startInitialLoad({
      subject: options.subject,
      critical: options.critical,
      read: () => {
        // Events published before a new read are already reflected in the
        // device snapshot. Only events racing that read need to win over it.
        if (released) pending.clear();
        return options.read();
      },
      apply: (items) => {
        const current = new Map(items.map((item) => [options.key(item), item]));
        for (const [key, change] of pending) {
          if (change.deleted) current.delete(key);
          else current.set(key, change.item);
        }
        begin();
        for (const [key, item] of collection.entries()) {
          if (!current.has(key)) write({ type: 'delete', value: item });
        }
        for (const item of current.values()) upsert(item);
        commit();
        loaded = true;
        pending.clear();
      },
      markReady: () => {
        released = true;
        if (!loaded) {
          begin();
          for (const change of pending.values()) applyEvent(change);
          commit();
        }
        markReady();
      },
    });
    return {
      cleanup: () => {
        load.cancel();
        window.eventBus.unsubscribe(subscriptionId);
      },
    };
  };
