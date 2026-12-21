import { beforeEach, expect, it, vi } from 'vitest';

import type { Workspace } from '@colanode/client/types';
import { WorkspaceStatus } from '@colanode/core';
import {
  getAccountWorkspaceUserId,
  getDefaultWorkspaceUserId,
  getWorkspaceUserId,
} from '@colanode/ui/routes/utils';

const fixtures = vi.hoisted(() => ({
  rows: [] as Workspace[],
  lastUsed: 'bad',
}));

vi.mock('@colanode/ui/collections', () => ({
  collections: {
    workspaces: {
      map: (fn: (row: Workspace) => unknown) => fixtures.rows.map(fn),
      values: () => fixtures.rows.values(),
      entries: () =>
        new Map(fixtures.rows.map((row) => [row.userId, row])).entries(),
    },
    metadata: { get: () => ({ value: JSON.stringify(fixtures.lastUsed) }) },
  },
}));

const workspace = (userId: string, localAvailable?: boolean): Workspace => ({
  userId,
  workspaceId: 'shared-db',
  accountId: 'account',
  name: userId,
  role: 'owner',
  status: WorkspaceStatus.Active,
  localAvailable,
});

beforeEach(() => {
  fixtures.rows = [workspace('bad', false), workspace('healthy', true)];
  fixtures.lastUsed = 'bad';
});

it('skips an unavailable last-used workspace for home, account switching, and shared workspace links', () => {
  expect(getDefaultWorkspaceUserId()).toBe('healthy');
  expect(getAccountWorkspaceUserId('account')).toBe('healthy');
  expect(getWorkspaceUserId('shared-db')).toBe('healthy');
});

it('leaves a failed direct link addressable without choosing it for home', () => {
  fixtures.rows = [workspace('bad', false)];
  expect(getDefaultWorkspaceUserId()).toBeUndefined();
  expect(getAccountWorkspaceUserId('account')).toBeUndefined();
  expect(getWorkspaceUserId('shared-db')).toBe('bad');
});

it('restores normal routing after successful recovery, including older list entries', () => {
  fixtures.rows = [workspace('bad', true), workspace('healthy')];
  expect(getDefaultWorkspaceUserId()).toBe('bad');
  fixtures.lastUsed = 'healthy';
  expect(getAccountWorkspaceUserId('account')).toBe('healthy');
});
