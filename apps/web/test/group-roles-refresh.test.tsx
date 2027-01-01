// Added in the Tsuzunowa fork.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

import { useGroupRoles } from '@colanode/ui/hooks/use-group-roles';

it('takes a role on a page while the screen stays open', async () => {
  let publish = (_: object) => {};
  let roles = {};
  Object.assign(window, {
    colanode: { executeQuery: async () => roles },
    eventBus: {
      subscribe: (listener: typeof publish) => {
        publish = listener;
        return 'test';
      },
      unsubscribe: vi.fn(),
    },
  });
  const client = new QueryClient();
  const { result } = renderHook(() => useGroupRoles('reader'), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(result.current).toEqual({});

  for (const given of [{ page: 'editor' }, {}]) {
    roles = given;
    act(() =>
      publish({ type: 'workspace.updated', workspace: { userId: 'reader' } })
    );
    await waitFor(() => expect(result.current).toEqual(given));
  }
});
