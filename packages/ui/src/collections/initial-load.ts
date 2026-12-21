import { toast } from 'sonner';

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

const outstanding = new Set<() => void>();

const announce = () => {
  toast.error('Could not read everything stored on this device.', {
    id: TOAST_ID,
    description: 'Some of what you see may be missing.',
    action: {
      label: 'Try again',
      onClick: () => {
        const retries = [...outstanding];
        outstanding.clear();
        toast.dismiss(TOAST_ID);
        for (const retry of retries) retry();
      },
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
      outstanding.delete(retry);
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
      outstanding.add(retry);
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
      outstanding.delete(retry);
      clearTimeout(retryTimer);
      retryTimer = undefined;
    },
  };
};
