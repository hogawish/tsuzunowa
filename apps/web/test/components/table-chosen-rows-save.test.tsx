import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import type { ReactNode } from 'react';
import { toast } from 'sonner';
import { afterEach, expect, it, vi } from 'vitest';

import type { NodeUpdateMutationInput } from '@colanode/client/mutations';
import type { LocalDatabaseViewNode } from '@colanode/client/types';
import { createNodesCollection } from '@colanode/ui/collections/nodes';
import { TableChosenRowsAction } from '@colanode/ui/components/databases/tables/table-chosen-rows-action';
import { DatabaseContext } from '@colanode/ui/contexts/database';
import { DatabaseViewContext } from '@colanode/ui/contexts/database-view';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';
import { useChosenRows } from '@colanode/ui/hooks/use-chosen-rows';

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const fixture = async (recordIds?: string[]) => {
  let saved = {
    id: 'view',
    type: 'database_view',
    parentId: 'db',
    rootId: 'space',
    name: 'View',
    layout: 'table',
    index: 'a0',
    localRevision: '1',
    serverRevision: '1',
    recordIds,
    recordIdsEnabled: recordIds ? true : undefined,
  } as LocalDatabaseViewNode;
  let publish!: (event: unknown) => void;
  type Outcome = 'accepted' | 'rejected' | 'rpc-failed';
  const replies: Array<(outcome: Outcome) => void> = [];
  const mutate = vi.fn(async (input: NodeUpdateMutationInput) => {
    const outcome = await new Promise<Outcome>((resolve) =>
      replies.push(resolve)
    );
    if (outcome === 'rpc-failed')
      return { success: false, error: { message: 'Permission denied' } };
    if (outcome === 'rejected')
      return { success: true, output: { success: false } };
    saved = {
      ...saved,
      ...input.attributes,
      localRevision: String(Number(saved.localRevision) + 1),
    } as LocalDatabaseViewNode;
    publish({ type: 'node.updated', workspace: { userId: 'user' }, node: saved });
    return { success: true, output: { success: true } };
  });
  vi.stubGlobal('colanode', {
    executeQuery: async () => [saved],
    executeMutation: mutate,
  });
  vi.stubGlobal('eventBus', {
    subscribe: (listener: typeof publish) => {
      publish = listener;
      return 'sub';
    },
    unsubscribe: vi.fn(),
  });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  const nodes = createNodesCollection('user');
  await nodes.preload();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <WorkspaceContext.Provider
      value={{ userId: 'user', collections: { nodes } } as never}
    >
      <DatabaseContext.Provider
        value={{ id: 'db', canEdit: true, isLocked: false } as never}
      >
        <DatabaseViewContext.Provider value={{ id: 'view' } as never}>
          {children}
        </DatabaseViewContext.Provider>
      </DatabaseContext.Provider>
    </WorkspaceContext.Provider>
  );
  return { nodes, mutate, replies, wrapper, saved: () => saved };
};

it.each(['rejected', 'rpc-failed'] as const)(
  'keeps the selection and reports %s until a retry is actually saved',
  async (outcome) => {
    const f = await fixture();
    const onDone = vi.fn();
    try {
      render(
        <TableChosenRowsAction
          ids={['row-1']}
          disabled={false}
          onDone={onDone}
        />,
        { wrapper: f.wrapper }
      );
      fireEvent.click(screen.getByRole('button', { name: 'Show only selected' }));
      const confirm = screen.getByRole('button', { name: 'Show only 1 row' });
      fireEvent.click(confirm);
      await waitFor(() => expect(f.replies).toHaveLength(1));
      expect(confirm).toBeDisabled();
      expect(f.nodes.get('view')).toMatchObject({ recordIds: undefined });
      expect(onDone).not.toHaveBeenCalled();
      expect(toast.success).not.toHaveBeenCalled();

      await act(async () => f.replies[0]!(outcome));
      await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
      expect(confirm).toBeEnabled();
      expect(onDone).not.toHaveBeenCalled();
      expect(toast.success).not.toHaveBeenCalled();
      expect(f.saved().recordIds).toBeUndefined();

      fireEvent.click(confirm);
      await waitFor(() => expect(f.replies).toHaveLength(2));
      expect(onDone).not.toHaveBeenCalled();
      await act(async () => f.replies[1]!('accepted'));
      await waitFor(() => expect(onDone).toHaveBeenCalledOnce());
      expect(toast.success).toHaveBeenCalledOnce();
      expect(f.saved()).toMatchObject({
        recordIds: ['row-1'],
        recordIdsEnabled: true,
      });
      expect(f.nodes.get('view')).toMatchObject({ recordIds: ['row-1'] });
      expect(f.mutate).toHaveBeenCalledTimes(2);
    } finally {
      cleanup();
      await f.nodes.cleanup();
    }
  }
);

it('keeps the existing restriction when toggle or removal fails and guards a repeated action', async () => {
  const f = await fixture(['row-1', 'row-2']);
  try {
    const { result } = renderHook(useChosenRows, { wrapper: f.wrapper });
    let toggle!: Promise<boolean>;
    act(() => {
      toggle = result.current.setEnabled(false);
    });
    await waitFor(() => expect(f.replies).toHaveLength(1));
    expect(result.current.isSaving).toBe(true);
    await expect(result.current.remove()).resolves.toBe(false);
    expect(f.mutate).toHaveBeenCalledOnce();
    await act(async () => f.replies[0]!('rejected'));
    await expect(toggle).resolves.toBe(false);
    expect(f.nodes.get('view')).toMatchObject({ recordIdsEnabled: true });

    let remove!: Promise<boolean>;
    act(() => {
      remove = result.current.remove();
    });
    await waitFor(() => expect(f.replies).toHaveLength(2));
    await act(async () => f.replies[1]!('rpc-failed'));
    await expect(remove).resolves.toBe(false);
    expect(f.nodes.get('view')).toMatchObject({
      recordIds: ['row-1', 'row-2'],
      recordIdsEnabled: true,
    });
    expect(toast.error).toHaveBeenCalledTimes(2);
  } finally {
    cleanup();
    await f.nodes.cleanup();
  }
});
