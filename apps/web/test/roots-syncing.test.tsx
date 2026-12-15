import {
  createCollection,
  localOnlyCollectionOptions,
} from '@tanstack/react-db';
import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import type { Metadata } from '@colanode/client/types';
import { useRootsSyncing } from '@colanode/ui/hooks/use-roots-syncing';

const fixture = vi.hoisted(
  () => ({ metadata: undefined }) as { metadata: unknown }
);
vi.mock('@colanode/ui/collections', () => ({ collections: fixture }));

it('only follows explicit pending roots in the current workspace', async () => {
  const metadata = createCollection(
    localOnlyCollectionOptions<Metadata>({
      getKey: (item) => `${item.namespace}:${item.key}`,
      initialData: [
        { namespace: 'sync.root', key: 'workspace-a.space', value: 'false' },
        { namespace: 'sync.root', key: 'workspace-b.space', value: 'true' },
        { namespace: 'sync.root', key: 'workspace-b.other', value: 'null' },
        { namespace: 'unrelated', key: 'workspace-b.space', value: 'false' },
      ].map((item) => ({
        ...item,
        createdAt: '2026-12-15T00:00:00.000Z',
        updatedAt: null,
      })),
    })
  );
  fixture.metadata = metadata;
  const { result, rerender } = renderHook(
    ({ userId }) => useRootsSyncing(userId),
    { initialProps: { userId: 'workspace-a' } }
  );
  await waitFor(() => expect(result.current).toBe(true));
  rerender({ userId: 'workspace-b' });
  await waitFor(() => expect(result.current).toBe(false));
  await act(async () => {
    await metadata.update('sync.root:workspace-b.space', (draft) => {
      draft.value = 'false';
    }).isPersisted.promise;
  });
  await waitFor(() => expect(result.current).toBe(true));
  await act(async () => {
    await metadata.update('sync.root:workspace-b.space', (draft) => {
      draft.value = 'true';
    }).isPersisted.promise;
  });
  await waitFor(() => expect(result.current).toBe(false));
});
