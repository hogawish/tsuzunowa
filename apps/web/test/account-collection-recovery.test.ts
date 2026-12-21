import { expect, it, vi } from 'vitest';

import type { Account, Event, Workspace } from '@colanode/client/types';
import { WorkspaceStatus } from '@colanode/core';
import { createAccountsCollection } from '@colanode/ui/collections/accounts';
import { createWorkspacesCollection } from '@colanode/ui/collections/workspaces';

const account = (id: string, token: string): Account => ({
  id,
  token,
  name: id,
  email: id + '@example.invalid',
  server: 'server.example',
  deviceId: 'device',
  createdAt: '2026-01-01',
  updatedAt: null,
  syncedAt: null,
});
const workspace = (userId: string, name: string): Workspace => ({
  userId,
  workspaceId: 'shared-workspace',
  accountId: userId,
  name,
  role: 'owner',
  status: WorkspaceStatus.Active,
});

function fixture<T>() {
  const subscribers = new Map<string, (event: Event) => void>();
  let resolve!: (rows: T[]) => void;
  const snapshot = new Promise<T[]>((done) => {
    resolve = done;
  });
  Object.assign(window, {
    colanode: { executeQuery: vi.fn(() => snapshot) },
    eventBus: {
      subscribe: (subscriber: (event: Event) => void) => {
        const id = String(subscribers.size);
        subscribers.set(id, subscriber);
        return id;
      },
      unsubscribe: (id: string) => subscribers.delete(id),
    },
  });
  return {
    resolve,
    emit: (event: Event) => {
      for (const subscriber of subscribers.values()) subscriber(event);
    },
  };
}

it('contains rebuilt accounts even when their first create event was never published', async () => {
  const f = fixture<Account>();
  const collection = createAccountsCollection();
  try {
    const ready = collection.preload();
    f.emit({ type: 'account.updated', account: account('a', 'new-token') });
    f.emit({
      type: 'account.deleted',
      account: account('removed', 'old-token'),
    });
    // The snapshot was taken before the recovery and removal.
    f.resolve([
      { ...account('a', 'stale-token'), localAvailable: false },
      account('removed', 'old-token'),
    ]);
    await ready;
    expect(collection.size).toBe(1);
    expect(collection.get('a')?.token).toBe('new-token');
    expect(collection.get('a')?.localAvailable).toBe(true);
    expect(collection.get('removed')).toBeUndefined();

    f.emit({
      type: 'account.updated',
      account: account('recovered', 'recovered-token'),
    });
    expect(collection.get('recovered')?.token).toBe('recovered-token');
    f.emit({
      type: 'account.created',
      account: account('recovered', 'fresh-token'),
    });
    expect(collection.get('recovered')?.token).toBe('fresh-token');
    expect(collection.size).toBe(2);
    f.emit({
      type: 'account.deleted',
      account: account('recovered', 'fresh-token'),
    });
    expect(collection.size).toBe(1);
  } finally {
    await collection.cleanup();
  }
});

it('makes rebuilt workspaces visible and distinguishes memberships in the same workspace', async () => {
  const f = fixture<Workspace>();
  const collection = createWorkspacesCollection();
  try {
    const ready = collection.preload();
    f.emit({
      type: 'workspace.updated',
      workspace: workspace('member-a', 'recovered'),
    });
    f.emit({
      type: 'workspace.deleted',
      workspace: workspace('removed', 'removed'),
    });
    f.resolve([
      { ...workspace('member-a', 'stale'), localAvailable: false },
      workspace('removed', 'removed'),
    ]);
    await ready;
    expect(collection.size).toBe(1);
    expect(collection.get('member-a')?.name).toBe('recovered');
    expect(collection.get('member-a')?.localAvailable).toBe(true);
    f.emit({
      type: 'workspace.updated',
      workspace: workspace('member-b', 'second membership'),
    });
    f.emit({
      type: 'workspace.updated',
      workspace: workspace('member-a', 'renamed'),
    });
    expect(collection.size).toBe(2);
    expect(collection.get('member-a')?.name).toBe('renamed');
    expect(collection.get('member-b')?.name).toBe('second membership');
    f.emit({
      type: 'workspace.deleted',
      workspace: workspace('member-a', 'renamed'),
    });
    expect(collection.get('member-a')).toBeUndefined();
    expect(collection.get('member-b')?.name).toBe('second membership');
  } finally {
    await collection.cleanup();
  }
});
