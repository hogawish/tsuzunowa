import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// These six lists are read once when the app opens, and nothing is drawn
// until every one of them reports that it is ready. A read that fails
// without reporting therefore does not lose one list -- it holds the app.

const toasts: { id?: string; message: string; retry?: () => void }[] = [];
const errors: unknown[][] = [];

// sonner replaces a message that carries an id it is already showing
// instead of stacking a second one. That is what collapses six failures
// into one, so the stand-in has to do the same or the test proves nothing.
vi.mock('sonner', () => ({
  toast: {
    error: (
      message: string,
      options?: { id?: string; action?: { onClick: () => void } }
    ) => {
      const shown = {
        id: options?.id,
        message,
        retry: options?.action?.onClick,
      };
      const standing = options?.id
        ? toasts.findIndex((toast) => toast.id === options.id)
        : -1;
      if (standing === -1) toasts.push(shown);
      else toasts[standing] = shown;
    },
    dismiss: (id?: string) => {
      const standing = toasts.findIndex((toast) => toast.id === id);
      if (standing !== -1) toasts.splice(standing, 1);
    },
  },
}));

import { hasCriticalInitialLoadFailure } from '@colanode/ui/collections/initial-load';
import { createAccountsCollection } from '@colanode/ui/collections/accounts';
import { createMetadataCollection } from '@colanode/ui/collections/metadata';
import { createServersCollection } from '@colanode/ui/collections/servers';
import { createTabsCollection } from '@colanode/ui/collections/tabs';
import { createTempFilesCollection } from '@colanode/ui/collections/temp-files';
import { createWorkspacesCollection } from '@colanode/ui/collections/workspaces';

type Row = Record<string, unknown>;

// One row per list, in the shape its key is read from.
const lists: Record<string, Row[]> = {
  'account.list': [{ id: 'a1', server: 'one', name: 'Ada' }],
  'workspace.list': [{ userId: 'u1', workspaceId: 'w1', accountId: 'a1' }],
  'server.list': [{ domain: 'one.example', name: 'One' }],
  'metadata.list': [{ namespace: 'app', key: 'workspace', value: '"u1"' }],
  'tabs.list': [{ id: 't1', location: '/', index: '1' }],
  'temp.file.list': [{ id: 'f1', name: 'note.txt' }],
};

const collections = {
  accounts: { create: createAccountsCollection, query: 'account.list' },
  workspaces: { create: createWorkspacesCollection, query: 'workspace.list' },
  servers: { create: createServersCollection, query: 'server.list' },
  metadata: { create: createMetadataCollection, query: 'metadata.list' },
  tabs: { create: createTabsCollection, query: 'tabs.list' },
  tempFiles: { create: createTempFilesCollection, query: 'temp.file.list' },
};

let answer: (type: string) => Promise<Row[]>;
let calls = 0;

beforeEach(() => {
  calls = 0;
  toasts.length = 0;
  errors.length = 0;
  vi.spyOn(console, 'error').mockImplementation((...args) => {
    errors.push(args);
  });
  vi.useFakeTimers();
  Object.assign(globalThis.window, {
    colanode: {
      executeQuery: (input: { type: string }) => {
        calls++;
        return answer(input.type);
      },
    },
    eventBus: { subscribe: () => 'subscription', unsubscribe: () => {} },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Preloadable = {
  preload: () => Promise<unknown>;
  cleanup: () => Promise<unknown>;
  size: number;
};

// The retries are short, so five seconds covers every one of them.
const settle = async (collection: Preloadable) => {
  const preloaded = collection.preload();
  await vi.advanceTimersByTimeAsync(5_000);
  await preloaded;
};

describe.each(Object.entries(collections))(
  'the %s list the app waits for at startup',
  (_name, { create }) => {
    it('fills from the device and says nothing', async () => {
      answer = (type) => Promise.resolve(lists[type] ?? []);
      const collection = create() as unknown as Preloadable;

      await settle(collection);

      expect(collection.size).toBe(1);
      expect(calls).toBe(1);
      expect(toasts).toHaveLength(0);
      await collection.cleanup();
    });

    it('tries again, and says nothing when the retry answers', async () => {
      answer = (type) =>
        calls === 1
          ? Promise.reject(new Error('database busy'))
          : Promise.resolve(lists[type] ?? []);
      const collection = create() as unknown as Preloadable;

      await settle(collection);

      expect(collection.size).toBe(1);
      expect(calls).toBe(2);
      expect(toasts).toHaveLength(0);
      await collection.cleanup();
    });

    it('stops the app waiting when the read keeps failing, and says so', async () => {
      answer = () => Promise.reject(new Error('database gone'));
      const collection = create() as unknown as Preloadable;

      // Without this, the promise below never settles and every screen in
      // the application waits behind it for the rest of the session.
      await settle(collection);

      expect(collection.size).toBe(0);
      expect(calls).toBe(4);
      // An unread list and an empty one look the same once the waiting
      // stops, so the person is told, with a way to ask again.
      expect(toasts).toHaveLength(1);
      expect(toasts[0]!.retry).toBeTypeOf('function');
      expect(errors).toHaveLength(1);
      // Named, so the one that failed can be looked up afterwards.
      expect(String(errors[0]![0])).toMatch(/^Could not read .+\.$/);
      await collection.cleanup();
    });

    it('fills on a manual retry after it gave up', async () => {
      answer = () => Promise.reject(new Error('database gone'));
      const collection = create() as unknown as Preloadable;
      await settle(collection);
      expect(collection.size).toBe(0);

      answer = (type) => Promise.resolve(lists[type] ?? []);
      toasts[0]!.retry!();
      await vi.advanceTimersByTimeAsync(0);

      expect(collection.size).toBe(1);
      expect(calls).toBe(5);
      expect(toasts).toHaveLength(0);
      await collection.cleanup();
    });
  }
);

describe('when several of the lists fail at once', () => {
  it('says it once, not once per list', async () => {
    answer = () => Promise.reject(new Error('database gone'));
    const opened = Object.values(collections).map(
      ({ create }) => create() as unknown as Preloadable
    );

    await Promise.all(opened.map((collection) => settle(collection)));

    // Six messages would say the same thing six times, and there is only
    // one thing the person can do about it.
    expect(toasts).toHaveLength(1);
    // Each one is still named where it can be looked up.
    expect(errors).toHaveLength(6);

    answer = (type) => Promise.resolve(lists[type] ?? []);
    toasts[0]!.retry!();
    await vi.advanceTimersByTimeAsync(0);

    // One press asks for all of them again, not just the first.
    for (const collection of opened) expect(collection.size).toBe(1);
    expect(toasts).toHaveLength(0);
    for (const collection of opened) await collection.cleanup();
  });
});

it('keeps a failed critical list blocked until its actual retry succeeds', async () => {
  answer = () => Promise.reject(new Error('database gone'));
  const accounts = createAccountsCollection();
  const tempFiles = createTempFilesCollection();
  await Promise.all([settle(accounts), settle(tempFiles)]);
  expect(hasCriticalInitialLoadFailure()).toBe(true);

  let resolveAccounts!: (rows: Row[]) => void;
  answer = (type) =>
    type === 'account.list'
      ? new Promise((resolve) => {
          resolveAccounts = resolve;
        })
      : Promise.reject(new Error('temp files unavailable'));
  toasts[0]!.retry!();
  await vi.advanceTimersByTimeAsync(0);
  expect(hasCriticalInitialLoadFailure()).toBe(true);
  resolveAccounts(lists['account.list']!);
  await vi.advanceTimersByTimeAsync(5000);
  expect(hasCriticalInitialLoadFailure()).toBe(false);
  expect(toasts).toHaveLength(1);
  await accounts.cleanup();
  await tempFiles.cleanup();
});

it('reconciles live metadata updates and deletes with a stale retry snapshot', async () => {
  let emit!: (event: unknown) => void;
  window.eventBus.subscribe = ((callback: (event: unknown) => void) => {
    emit = callback;
    return 'subscription';
  }) as typeof window.eventBus.subscribe;
  answer = () => Promise.reject(new Error('database gone'));
  const collection = createMetadataCollection();
  await settle(collection);
  emit({
    type: 'metadata.updated',
    metadata: { namespace: 'app', key: 'workspace', value: 'early' },
  });
  expect(collection.get('app.workspace')?.value).toBe('early');

  let resolve!: (rows: Row[]) => void;
  answer = () =>
    new Promise((reply) => {
      resolve = reply;
    });
  toasts[0]!.retry!();
  emit({
    type: 'metadata.updated',
    metadata: { namespace: 'app', key: 'workspace', value: 'new' },
  });
  emit({
    type: 'metadata.deleted',
    metadata: { namespace: 'app', key: 'deleted', value: 'old' },
  });
  resolve([
    { namespace: 'app', key: 'workspace', value: 'old' },
    { namespace: 'app', key: 'deleted', value: 'old' },
  ]);
  await vi.advanceTimersByTimeAsync(0);
  expect(collection.get('app.workspace')?.value).toBe('new');
  expect(collection.has('app.deleted')).toBe(false);
  expect(collection.size).toBe(1);
  expect(toasts).toHaveLength(0);
  await collection.cleanup();
});

it('applies account events even after a failed initial read while retaining the failure gate', async () => {
  let emit!: (event: unknown) => void;
  window.eventBus.subscribe = ((callback: (event: unknown) => void) => {
    emit = callback;
    return 'subscription';
  }) as typeof window.eventBus.subscribe;
  answer = () => Promise.reject(new Error('database gone'));
  const collection = createAccountsCollection();
  await settle(collection);
  emit({ type: 'account.updated', account: { id: 'a1', name: 'Ada' } });
  expect(collection.get('a1')?.localAvailable).toBe(true);
  expect(hasCriticalInitialLoadFailure()).toBe(true);
  emit({ type: 'account.deleted', account: { id: 'a1' } });
  expect(collection.has('a1')).toBe(false);
  await collection.cleanup();
});
