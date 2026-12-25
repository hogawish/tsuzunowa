import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createDownloadsCollection } from '@colanode/ui/collections/downloads';
import { createUploadsCollection } from '@colanode/ui/collections/uploads';
import { createUsersCollection } from '@colanode/ui/collections/users';

type Row = Record<string, unknown>;

let emit: (event: unknown) => void;
let stored: Row[];

beforeEach(() => {
  const listeners = new Map<string, (event: unknown) => void>();
  emit = (event) => {
    for (const listener of listeners.values()) listener(event);
  };
  Object.assign(globalThis.window, {
    colanode: { executeQuery: vi.fn(async () => stored) },
    eventBus: {
      subscribe: (listener: (event: unknown) => void) => {
        const id = String(listeners.size);
        listeners.set(id, listener);
        return id;
      },
      unsubscribe: (id: string) => listeners.delete(id),
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

const here = { workspaceId: 'w1', userId: 'actor', accountId: 'a1' };
const elsewhere = { workspaceId: 'w2', userId: 'other', accountId: 'a1' };
const guest = { id: 'member', name: 'Member', avatar: null, role: 'guest' };

describe('the users of a workspace', () => {
  it.each(['user.created', 'user.updated'])(
    'shows a change to a listed user that arrives as %s',
    async (type) => {
      stored = [guest];
      const users = createUsersCollection('actor');
      await users.preload();

      emit({ type, workspace: here, user: { ...guest, role: 'admin' } });
      expect(users.get('member')?.role).toBe('admin');

      // The list still follows what comes next.
      emit({
        type,
        workspace: here,
        user: { ...guest, name: 'Renamed', avatar: 'icon', role: 'none' },
      });
      expect(users.get('member')).toMatchObject({
        name: 'Renamed',
        avatar: 'icon',
        role: 'none',
      });
      expect(users.size).toBe(1);
      await users.cleanup();
    }
  );

  it('keeps a change that arrives while the list is being read', async () => {
    let answer!: (rows: Row[]) => void;
    window.colanode.executeQuery = (() =>
      new Promise((resolve) => {
        answer = resolve;
      })) as never;
    const users = createUsersCollection('actor');
    const ready = users.preload();

    emit({
      type: 'user.updated',
      workspace: here,
      user: { ...guest, role: 'admin' },
    });
    answer([guest]);
    await ready;

    expect(users.get('member')?.role).toBe('admin');
    await users.cleanup();
  });
});

describe.each([
  ['user', createUsersCollection, 'id'],
  ['upload', createUploadsCollection, 'fileId'],
  ['download', createDownloadsCollection, 'id'],
] as const)('the %s list with two workspaces open', (name, create, key) => {
  it('leaves out what belongs to the other workspace', async () => {
    stored = [];
    const list = create('actor');
    await list.preload();

    for (const change of ['created', 'updated']) {
      emit({
        type: `${name}.${change}`,
        workspace: elsewhere,
        [name]: { [key]: 'theirs' },
      });
    }
    emit({
      type: `${name}.created`,
      workspace: here,
      [name]: { [key]: 'ours' },
    });

    expect([...list.keys()]).toEqual(['ours']);
    await list.cleanup();
  });
});
