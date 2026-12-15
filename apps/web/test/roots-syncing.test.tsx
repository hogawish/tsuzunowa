import { renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

const rows = vi.hoisted(
  () => ({ value: undefined }) as { value: unknown[] | undefined }
);
vi.mock('@tanstack/react-db', () => ({
  eq: () => true,
  useLiveQuery: () => ({ data: rows.value }),
}));
vi.mock('@colanode/ui/collections', () => ({ collections: { metadata: {} } }));

import { useRootsSyncing } from '@colanode/ui/hooks/use-roots-syncing';

const read = (userId?: string) =>
  renderHook(() => useRootsSyncing(userId)).result.current;

it('is pending while a space of this user is behind', () => {
  rows.value = [
    { key: 'actor.space-a', value: 'true' },
    { key: 'actor.space-b', value: 'false' },
  ];
  expect(read('actor')).toBe(true);
});

it('is not pending once every space of this user has been read', () => {
  rows.value = [
    { key: 'actor.space-a', value: 'true' },
    { key: 'actor.space-b', value: 'true' },
  ];
  expect(read('actor')).toBe(false);
});

it('ignores spaces belonging to another user of this device', () => {
  rows.value = [{ key: 'someone-else.space-a', value: 'false' }];
  expect(read('actor')).toBe(false);
});

it('is not pending when nothing has been recorded yet', () => {
  // A node that really is gone must still be reported as gone, so an absent
  // record is not read as a space that is behind.
  rows.value = [];
  expect(read('actor')).toBe(false);
  rows.value = undefined;
  expect(read('actor')).toBe(false);
});
