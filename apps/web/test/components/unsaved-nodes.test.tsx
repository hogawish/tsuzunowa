import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { type ReactNode, useContext, useState } from 'react';
import { toast } from 'sonner';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createNodesCollection } from '@colanode/ui/collections/nodes';
import { ChannelCreateDialog } from '@colanode/ui/components/channels/channel-create-dialog';
import { DatabaseCreateDialog } from '@colanode/ui/components/databases/database-create-dialog';
import { FieldCreatePopover } from '@colanode/ui/components/databases/fields/field-create-popover';
import { View } from '@colanode/ui/components/databases/view';
import { ViewCreateDialog } from '@colanode/ui/components/databases/view-create-dialog';
import { FolderCreateDialog } from '@colanode/ui/components/folders/folder-create-dialog';
import { NodeDeleteDialog } from '@colanode/ui/components/nodes/node-delete-dialog';
import { PageCreateDialog } from '@colanode/ui/components/pages/page-create-dialog';
import { SpaceCreateDialog } from '@colanode/ui/components/spaces/space-create-dialog';
import { DatabaseContext } from '@colanode/ui/contexts/database';
import { DatabaseViewContext } from '@colanode/ui/contexts/database-view';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@colanode/ui/components/avatars/avatar', () => ({
  Avatar: () => null,
}));
vi.mock('@colanode/ui/components/avatars/avatar-popover', () => ({
  AvatarPopover: () => null,
}));
vi.mock('@colanode/ui/hooks/use-metadata', () => ({
  useMetadata: () => [undefined, vi.fn()],
}));
// A table names a new row in place; the other layouts open it.
vi.mock('@colanode/ui/components/databases/list-view', () => ({
  ListView: () => {
    const view = useContext(DatabaseViewContext);
    return <button onClick={() => void view.createRecord()}>Add row</button>;
  },
}));

const base = {
  createdAt: '2026-01-01T00:00:00.000Z',
  createdBy: 'user',
  updatedAt: null,
  updatedBy: null,
  localRevision: '0',
  serverRevision: '0',
};
const database = {
  ...base,
  id: 'db',
  type: 'database',
  name: 'Rows',
  parentId: 'space',
  rootId: 'space',
  fields: {},
};
const view = {
  ...base,
  id: 'view',
  type: 'database_view',
  name: 'List',
  parentId: 'db',
  rootId: 'space',
  layout: 'list',
  index: 'a0',
};

type Input = { type: string; nodeId: string; attributes: object };
const open: { cleanup: () => Promise<void> }[] = [];
afterEach(async () => {
  for (const [, options] of vi.mocked(toast.error).mock.calls)
    (options as { onDismiss?: () => void } | undefined)?.onDismiss?.();
  cleanup();
  for (const nodes of open.splice(0)) await nodes.cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

// The component, the collection and the router are real. The worker's answer
// is made up, and held back until the test gives it.
const mount = async (children: ReactNode, path = '/workspace/user/db') => {
  let publish!: (event: unknown) => void;
  const replies: ((saved: boolean) => void)[] = [];
  const mutate = vi.fn(async (input: Input) => {
    const saved = await new Promise<boolean>((resolve) =>
      replies.push(resolve)
    );
    if (!saved) return { success: false, error: { message: 'No' } };
    publish({
      type: input.type === 'node.create' ? 'node.created' : 'node.updated',
      workspace: { userId: 'user' },
      node: { ...base, ...input.attributes, id: input.nodeId },
    });
    return { success: true, output: { success: true } };
  });
  vi.stubGlobal('colanode', {
    executeQuery: async (input: { type: string }) =>
      input.type === 'creation.capability' ? true : [database, view],
    executeMutation: mutate,
  });
  vi.stubGlobal('eventBus', {
    subscribe: (listener: typeof publish) => {
      publish = listener;
      return 'subscription';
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
  open.push(nodes);
  await nodes.preload();
  await waitFor(() => expect(nodes.has('db')).toBe(true));

  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={new QueryClient()}>
        <WorkspaceContext.Provider
          value={
            {
              userId: 'user',
              accountId: 'account',
              collections: { nodes },
            } as never
          }
        >
          <DatabaseContext.Provider
            value={
              {
                ...database,
                canEdit: true,
                isLocked: false,
                fields: [],
              } as never
            }
          >
            {children}
            <Outlet />
          </DatabaseContext.Provider>
        </WorkspaceContext.Provider>
      </QueryClientProvider>
    ),
  });
  const workspace = createRoute({
    getParentRoute: () => root,
    path: '/workspace/$userId',
  });
  const home = createRoute({ getParentRoute: () => workspace, path: 'home' });
  const node = createRoute({
    getParentRoute: () => workspace,
    path: '$nodeId',
  });
  const modal = createRoute({
    getParentRoute: () => node,
    path: 'modal/$modalNodeId',
  });
  const router = createRouter({
    routeTree: root.addChildren([
      workspace.addChildren([home, node.addChildren([modal])]),
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  render(<RouterProvider router={router as never} />);
  await waitFor(() => expect(router.state.status).toBe('idle'));
  const reply = async (saved: boolean) => {
    await waitFor(() => expect(replies).not.toHaveLength(0));
    await act(async () => replies.shift()!(saved));
  };
  return {
    nodes,
    mutate,
    reply,
    path: () => router.state.location.pathname,
  };
};

const Opened = ({
  dialog: Dialog,
}: {
  dialog: (props: {
    spaceId: string;
    open: boolean;
    onOpenChange: (open: boolean) => void;
  }) => ReactNode;
}) => {
  const [isOpen, setOpen] = useState(true);
  return <Dialog spaceId="space" open={isOpen} onOpenChange={setOpen} />;
};

describe.each([
  ['channel', ChannelCreateDialog, true],
  ['folder', FolderCreateDialog, true],
  ['page', PageCreateDialog, true],
  ['database', DatabaseCreateDialog, true],
  ['space', SpaceCreateDialog, false],
  ['view', ViewCreateDialog, false],
] as const)('the dialog for a new %s', (type, dialog, opensIt) => {
  const create = async () => {
    const f = await mount(<Opened dialog={dialog as never} />);
    const name = (await screen.findAllByRole('textbox'))[0]!;
    fireEvent.change(name, { target: { value: 'Typed by hand' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(f.mutate).toHaveBeenCalledOnce());
    return { ...f, name };
  };

  it('stays open with what was typed when nothing is saved', async () => {
    const f = await create();
    // Pressing it twice does not make two.
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await f.reply(false);
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(
        `Could not create the ${type} “Typed by hand”.`
      )
    );
    expect(f.mutate).toHaveBeenCalledOnce();
    expect(f.name).toBeInTheDocument();
    expect(f.name).toHaveValue('Typed by hand');
    expect(f.path()).toBe('/workspace/user/db');
    expect([...f.nodes.keys()].sort()).toEqual(['db', 'view']);

    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(f.mutate).toHaveBeenCalledTimes(2));
  });

  it('closes once it is saved', async () => {
    const f = await create();
    await f.reply(true);
    if (type === 'database' || type === 'space') await f.reply(true);
    await waitFor(() => expect(f.name).not.toBeInTheDocument());
    const id = f.mutate.mock.calls[0]![0].nodeId;
    await waitFor(() =>
      expect(f.path()).toBe('/workspace/user/' + (opensIt ? id : 'db'))
    );
    expect(f.nodes.has(id)).toBe(true);
    expect(toast.error).not.toHaveBeenCalled();
  });
});

describe('a new column', () => {
  const create = async () => {
    const onSuccess = vi.fn();
    const f = await mount(
      <FieldCreatePopover button={<button>New</button>} onSuccess={onSuccess} />
    );
    fireEvent.click(await screen.findByText('New'));
    const name = await screen.findByPlaceholderText('Field name');
    fireEvent.change(name, { target: { value: 'Typed by hand' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    return { ...f, name, onSuccess };
  };

  it('stays in its form when it is not saved', async () => {
    const f = await create();
    await f.reply(false);
    await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
    expect(f.name).toHaveValue('Typed by hand');
    expect(f.onSuccess).not.toHaveBeenCalled();
    expect(f.nodes.get('db')).toMatchObject({ fields: {} });
  });

  it('is handed on once it is saved', async () => {
    const f = await create();
    await f.reply(true);
    await waitFor(() => expect(f.onSuccess).toHaveBeenCalledOnce());
    expect(f.name).not.toBeInTheDocument();
    expect(toast.error).not.toHaveBeenCalled();
  });
});

describe('a new row', () => {
  const create = async () => {
    const f = await mount(<View view={view as never} />);
    fireEvent.click(await screen.findByText('Add row'));
    await waitFor(() => expect(f.mutate).toHaveBeenCalledOnce());
    const id = f.mutate.mock.calls[0]![0].nodeId;
    // It opens at once, without waiting for the answer.
    await waitFor(() =>
      expect(f.path()).toBe('/workspace/user/db/modal/' + id)
    );
    return { ...f, id };
  };

  it('does not leave its empty window open when it is not saved', async () => {
    const f = await create();
    await f.reply(false);
    await waitFor(() => expect(f.path()).toBe('/workspace/user/db'));
    expect(f.nodes.has(f.id)).toBe(false);
    expect(toast.error).toHaveBeenCalledOnce();
  });

  it('stays open when it is saved', async () => {
    const f = await create();
    await f.reply(true);
    expect(f.path()).toBe('/workspace/user/db/modal/' + f.id);
    expect(f.nodes.has(f.id)).toBe(true);
    expect(toast.error).not.toHaveBeenCalled();
  });
});

it('puts a node back that could not be deleted', async () => {
  const f = await mount(
    <NodeDeleteDialog
      id="db"
      title="Delete?"
      description="Really"
      open
      onOpenChange={vi.fn()}
    />
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(f.path()).toBe('/workspace/user/home'));
  expect(f.nodes.has('db')).toBe(false);
  await f.reply(false);
  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      'Could not delete the database “Rows”.'
    )
  );
  expect(f.nodes.has('db')).toBe(true);
});
