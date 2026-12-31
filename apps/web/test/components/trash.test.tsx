import {
  createCollection,
  localOnlyCollectionOptions,
} from '@tanstack/react-db';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import type { ContextType, ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { LocalNode } from '@colanode/client/types';
import { type DeletedNode, generateId, IdType } from '@colanode/core';
import { SidebarTrash } from '@colanode/ui/components/layouts/sidebars/sidebar-trash';
import {
  NodeDeleteDialog,
  useNodeDelete,
} from '@colanode/ui/components/nodes/node-delete-dialog';
import { DeletedNotice } from '@colanode/ui/components/trash/deleted-notice';
import { TrashContainer } from '@colanode/ui/components/trash/trash-container';
import { ServerContext } from '@colanode/ui/contexts/server';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

vi.mock('@colanode/ui/components/ui/link', () => ({
  Link: ({ children, ...rest }: { children: ReactNode }) => (
    <a aria-label={(rest as { 'aria-label'?: string })['aria-label']}>
      {children}
    </a>
  ),
}));
vi.mock('@colanode/ui/components/layouts/containers/container', () => ({
  Container: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<object>()),
  useRouter: () => router,
}));
const router = vi.hoisted(() => ({
  state: { matches: [] as { routeId: string; params: object }[] },
  latestLocation: { pathname: '/home' },
  navigate: vi.fn(),
}));
const toasts = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  loading: vi.fn(),
  dismiss: vi.fn(),
}));
vi.mock('sonner', () => ({ toast: toasts }));

const me = generateId(IdType.User);
const spaceId = generateId(IdType.Space);
const chatId = generateId(IdType.Chat);
const now = Date.now();
const DAY = 86_400_000;

const item = (
  name: string,
  changes: Partial<DeletedNode> = {}
): DeletedNode => ({
  id: generateId(IdType.Page),
  type: 'page',
  name,
  deletedAt: new Date(now - DAY).toISOString(),
  deletedBy: me,
  expiresAt: new Date(now + 29 * DAY - 1000).toISOString(),
  itemCount: 0,
  canDeleteForever: false,
  parent: { id: spaceId, name: 'Studio' },
  spaceName: 'Studio',
  ...changes,
});

type Input = {
  action: string;
  nodeId: string;
  nodeIds?: string[];
  search?: string;
  cursor?: { id: string };
};
let items: DeletedNode[] = [];
let pageSize = 50;
let batchSize = 100;
let isBack = true;
let failing = new Set<string>();
const calls: Input[] = [];
const answer = (input: Input) => {
  if (input.action === 'list') {
    const found = items.filter((one) => one.name.includes(input.search ?? ''));
    const start = input.cursor
      ? found.findIndex((one) => one.id === input.cursor!.id) + 1
      : 0;
    const page = found.slice(start, start + pageSize);
    const last = page.at(-1);
    return {
      items: page,
      nextCursor:
        last && start + pageSize < found.length
          ? { deletedAt: last.deletedAt, id: last.id }
          : null,
    };
  }
  if (input.action === 'undo') return isBack;
  if (input.action === 'read')
    return items.find((one) => one.id === input.nodeId) ?? null;
  // The server may have no time for all of them.
  return input.nodeIds!.slice(0, batchSize).map((nodeId) => {
    if (failing.has(nodeId))
      return { nodeId, status: 'failed', movedTo: null, message: 'Not now.' };
    items = items.filter((one) => one.id !== nodeId);
    return { nodeId, status: 'restored', movedTo: null, message: null };
  });
};

const show = (
  children: ReactNode,
  { role = 'collaborator', own = 'editor', days = 30 } = {}
) => {
  const nodes = createCollection(
    localOnlyCollectionOptions<LocalNode>({
      getKey: (node) => node.id,
      initialData: [
        {
          id: spaceId,
          rootId: spaceId,
          type: 'space',
          name: 'Studio',
          collaborators: { [me]: own },
        } as unknown as LocalNode,
      ],
    })
  );
  const users = createCollection(
    localOnlyCollectionOptions<{ id: string; name: string }>({
      getKey: (user) => user.id,
      initialData: [{ id: me, name: 'Avery' }],
    })
  );
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <ServerContext.Provider
        value={
          {
            attributes: { trashDays: days || undefined },
          } as unknown as ContextType<typeof ServerContext>
        }
      >
        <WorkspaceContext.Provider
          value={
            {
              userId: me,
              role,
              collections: { nodes, users },
            } as unknown as ContextType<typeof WorkspaceContext>
          }
        >
          {children}
        </WorkspaceContext.Provider>
      </ServerContext.Provider>
    </QueryClientProvider>
  );
  return { ...view, nodes };
};

beforeEach(() => {
  items = [];
  pageSize = 50;
  batchSize = 100;
  isBack = true;
  router.state.matches = [];
  router.navigate.mockClear();
  failing = new Set();
  calls.length = 0;
  toasts.success.mockClear();
  toasts.error.mockClear();
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  Object.assign(window, {
    colanode: {
      executeMutation: async (input: Input) => {
        calls.push(input);
        return failing.has(input.nodeId)
          ? { success: false, error: { message: 'Not now.' } }
          : {
              success: true,
              output: { action: input.action, result: answer(input) },
            };
      },
    },
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const done = (action: string) =>
  calls
    .filter((call) => call.action === action)
    .flatMap((call) => call.nodeIds!);

it('lists what can be restored, and restores it', async () => {
  const page = item('Plan', { itemCount: 6 });
  items = [
    page,
    item('Studio B', { type: 'space', spaceName: null, parent: null }),
  ];
  show(<TrashContainer />);
  expect(await screen.findByText('Plan')).toBeTruthy();
  expect(
    screen.getByText('Items are deleted forever after 30 days.')
  ).toBeTruthy();
  expect(
    screen.getByText(/Studio · .* by Avery · with 6 items · 29 days left/)
  ).toBeTruthy();
  // Not for somebody who may only restore it.
  expect(screen.queryByLabelText('More for Plan')).toBeNull();
  fireEvent.click(screen.getByLabelText('Restore Plan'));
  await waitFor(() => expect(screen.queryByText('Plan')).toBeNull());
  expect(done('restore')).toEqual([page.id]);
  expect(toasts.success).toHaveBeenCalledWith('Restored “Plan”');
  expect(screen.getByText('Studio B')).toBeTruthy();
});

it('searches by name, and says when there is nothing', async () => {
  items = [item('Plan'), item('Budget')];
  show(<TrashContainer />);
  await screen.findByText('Plan and 1 more');
  const field = screen.getByLabelText('Search by name');
  fireEvent.change(field, { target: { value: 'Bud' } });
  expect(await screen.findByText('Budget')).toBeTruthy();
  fireEvent.change(field, { target: { value: 'nowhere' } });
  expect(await screen.findByText('Nothing found.')).toBeTruthy();
});

it('restores all that was deleted together, over several pages', async () => {
  const rows = Array.from({ length: 7 }, (_, index) =>
    item(`Row ${index}`, {
      type: 'record',
      parent: { id: 'table', name: 'Deliveries' },
      deletedAt: new Date(now - DAY - index * 1000).toISOString(),
    })
  );
  items = [...rows, item('Another')];
  pageSize = 3;
  batchSize = 2;
  show(<TrashContainer />);
  const restore = await screen.findByLabelText(
    'Restore 7 rows from Deliveries'
  );
  await waitFor(() =>
    expect((restore as HTMLButtonElement).disabled).toBe(false)
  );
  failing.add(rows[4]!.id);
  fireEvent.click(restore);
  await waitFor(() =>
    expect(toasts.error).toHaveBeenCalledWith('6 of 7 done. Not now.')
  );
  // One that fails does not hold up the others, and is still there.
  expect(done('restore')).toHaveLength(7 + 5 + 3 + 1);
  failing.clear();
  fireEvent.click(await screen.findByLabelText('Restore Row 4'));
  await waitFor(() =>
    expect(items.map((one) => one.name)).toEqual(['Another'])
  );
});

it('asks before it deletes forever', async () => {
  const page = item('Plan', { canDeleteForever: true });
  items = [page];
  show(<TrashContainer />);
  const more = await screen.findByLabelText('More for Plan');
  await act(async () => {
    fireEvent.keyDown(more, { key: 'Enter' });
  });
  fireEvent.click(await screen.findByText('Delete forever'));
  const dialog = await screen.findByRole('alertdialog');
  expect(dialog.textContent).toContain('This cannot be undone.');
  expect(done('delete-forever')).toEqual([]);
  fireEvent.click(within(dialog).getByText('Delete forever'));
  await waitFor(() => expect(done('delete-forever')).toEqual([page.id]));
});

it('says that it needs a connection', async () => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  Object.assign(window.colanode, {
    executeMutation: async () => ({ success: false, error: { message: '' } }),
  });
  show(<TrashContainer />);
  expect(await screen.findByText('Connect to see the trash.')).toBeTruthy();
  vi.restoreAllMocks();
});

it('is in the sidebar for people who can edit something', async () => {
  show(<SidebarTrash />);
  expect(await screen.findByLabelText('Trash')).toBeTruthy();
  expect(calls).toEqual([]);
  cleanup();

  // An older server, or one that keeps nothing.
  show(<SidebarTrash />, { days: 0 });
  expect(screen.queryByLabelText('Trash')).toBeNull();
  cleanup();

  show(<SidebarTrash />, { own: 'viewer' });
  await waitFor(() => expect(calls).toHaveLength(1));
  expect(screen.queryByLabelText('Trash')).toBeNull();
  cleanup();

  items = [item('Shared with me')];
  show(<SidebarTrash />, { own: 'viewer' });
  expect(await screen.findByLabelText('Trash')).toBeTruthy();
});

it('offers to restore what a link leads to', async () => {
  const page = item('Plan');
  items = [page];
  const onRestore = vi.fn();
  show(
    <DeletedNotice nodeId={page.id} onRestore={onRestore}>
      Not available
    </DeletedNotice>
  );
  expect(screen.getByText('Not available')).toBeTruthy();
  expect(await screen.findByText('“Plan” was deleted')).toBeTruthy();
  fireEvent.click(screen.getByText('Restore'));
  await waitFor(() => expect(onRestore).toHaveBeenCalled());
  cleanup();

  // Nothing tells it from a page that never was.
  show(<DeletedNotice nodeId={page.id}>Not available</DeletedNotice>);
  await waitFor(() => expect(done('read')).toHaveLength(2));
  expect(screen.getByText('Not available')).toBeTruthy();
});

it('says before a deletion whether it can be restored', async () => {
  const dialog = (id: string) => (
    <NodeDeleteDialog
      id={id}
      title="Delete?"
      description="Gone."
      open
      onOpenChange={() => {}}
    />
  );
  show(dialog(spaceId));
  expect(
    screen.getByText('Gone. You can restore it from Trash for 30 days.')
  ).toBeTruthy();
  cleanup();
  show(dialog(spaceId), { days: 0 });
  expect(screen.getByText('Gone. This action cannot be undone.')).toBeTruthy();
  cleanup();

  // What is in a chat is not kept.
  const file = generateId(IdType.File);
  const { nodes, unmount } = show(null);
  nodes.insert({ id: file, rootId: chatId, type: 'file' } as LocalNode);
  unmount();
  show(dialog(file));
  expect(screen.getByText('Gone. This action cannot be undone.')).toBeTruthy();
});

const DeleteButton = ({ id, onAsk }: { id: string; onAsk: () => void }) => {
  const deleteNode = useNodeDelete();
  return <button onClick={() => deleteNode(id, onAsk)}>Delete</button>;
};
const press = async (node: object, days?: number) => {
  const ask = vi.fn();
  const { id } = node as { id: string };
  const { nodes } = show(<DeleteButton id={id} onAsk={ask} />, { days });
  if (!nodes.has(id)) nodes.insert(node as LocalNode);
  fireEvent.click(screen.getByText('Delete'));
  await act(async () => {});
  return { ask, isGone: !nodes.has(id) };
};
const page = { id: generateId(IdType.Page), rootId: spaceId, type: 'page' };
type Undo = [string, { action: { label: string; onClick: () => void } }];

it('deletes a page without a question, and offers to undo it', async () => {
  router.state.matches = [
    { routeId: '/workspace/$userId/$nodeId', params: { nodeId: page.id } },
  ];
  const { ask, isGone } = await press({ ...page, name: 'Notes' });
  expect(ask).not.toHaveBeenCalled();
  expect(isGone).toBe(true);
  const [message, { action }] = toasts.success.mock.calls[0] as Undo;
  expect([message, action.label]).toEqual(['Deleted “Notes”', 'Undo']);

  // It was open, and is opened again.
  router.navigate.mockClear();
  action.onClick();
  await waitFor(() => expect(router.navigate).toHaveBeenCalledTimes(1));
  expect(router.navigate.mock.calls[0]![0]).toMatchObject({
    params: { nodeId: page.id },
  });
  expect(done('restore')).toEqual([]);
});

it('restores it on the server once that has deleted it', async () => {
  isBack = false;
  await press(page);
  const [message, { action }] = toasts.success.mock.calls[0] as Undo;
  expect(message).toBe('Deleted “Untitled”');
  action.onClick();
  await waitFor(() => expect(done('restore')).toEqual([page.id]));
  expect(toasts.error).not.toHaveBeenCalled();
  expect(router.navigate).not.toHaveBeenCalled();
});

it('says why it could not be undone', async () => {
  failing.add(page.id);
  await press(page);
  (toasts.success.mock.calls[0] as Undo)[1].action.onClick();
  await waitFor(() => expect(toasts.error).toHaveBeenCalledWith('Not now.'));
});

it('asks first for a Space, and for what is not kept', async () => {
  const chatFile = {
    id: generateId(IdType.File),
    rootId: chatId,
    type: 'file',
  };
  for (const [node, days] of [
    [{ id: spaceId }, 30],
    [chatFile, 30],
    [page, 0],
  ] as const) {
    const { ask, isGone } = await press(node, days);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(isGone).toBe(false);
    cleanup();
  }
  expect(toasts.success).not.toHaveBeenCalled();
});
