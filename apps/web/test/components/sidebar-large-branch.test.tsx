import {
  BasicIndex,
  createCollection,
  localOnlyCollectionOptions,
} from '@tanstack/react-db';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ContextType, ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

import type {
  LocalNode,
  LocalSpaceNode,
  Metadata,
} from '@colanode/client/types';
import { SpaceSidebarItem } from '@colanode/ui/components/spaces/space-sidebar-item';
import {
  ActiveNodePathProvider,
  usePublishNodePath,
} from '@colanode/ui/contexts/active-node-path';
import { ServerContext } from '@colanode/ui/contexts/server';

vi.mock('@colanode/ui/components/channels/channel-sidebar-item', () => ({
  ChannelSidebarItem: ({ channel }: { channel: { name: string } }) => (
    <span>{channel.name}</span>
  ),
}));

const fixture = vi.hoisted(() => ({
  nodes: null as unknown,
  metadata: null as unknown,
}));

vi.mock('@colanode/ui/collections', () => ({
  collections: {
    get metadata() {
      return fixture.metadata;
    },
  },
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({
    userId: 'member',
    workspaceId: 'workspace',
    collections: { nodes: fixture.nodes },
  }),
}));
vi.mock('@colanode/ui/contexts/app', () => ({
  useApp: () => ({ type: 'desktop' }),
}));
vi.mock('@colanode/ui/components/ui/link', () => ({
  Link: ({
    params,
    children,
  }: {
    params: { nodeId: string };
    children: ReactNode | ((props: { isActive: boolean }) => ReactNode);
  }) => (
    <a href={`/${params.nodeId}`}>
      {typeof children === 'function'
        ? children({ isActive: false })
        : children}
    </a>
  ),
}));
vi.mock('@colanode/ui/components/avatars/avatar', () => ({
  Avatar: () => null,
}));
vi.mock('@colanode/ui/components/nodes/node-delete-dialog', () => ({
  useNodeDelete: () => () => {},
  NodeDeleteDialog: () => null,
}));
vi.mock('@colanode/ui/components/pages/page-update-dialog', () => ({
  PageUpdateDialog: () => null,
}));
vi.mock('@colanode/ui/components/spaces/space-sidebar-dropdown', () => ({
  SpaceSidebarDropdown: () => null,
}));

const branchFixture = (width: number, customOrder = false) => {
  const common = {
    rootId: 'space',
    createdAt: '2026-12-11T00:00:00.000Z',
    createdBy: 'member',
  };
  const idAt = (index: number) => `row-${String(index).padStart(4, '0')}`;
  const space = {
    ...common,
    id: 'space',
    type: 'space',
    name: 'Fixture Space',
    visibility: 'private',
    collaborators: { member: 'admin' },
    children: customOrder
      ? { [idAt(width - 1)]: { id: idAt(width - 1), index: 'Zz' } }
      : {},
  } as LocalSpaceNode;
  const parent = {
    ...common,
    id: 'wide-page',
    type: 'page',
    name: 'Wide page',
    parentId: space.id,
  } as LocalNode;
  const rows = Array.from({ length: width }, (_, index): LocalNode => {
    const row = {
      ...common,
      id: idAt(index),
      name: idAt(index),
      parentId: parent.id,
    };
    // Match the reported mix in the large fixture and interleave both types.
    const isDatabase =
      Math.floor(((index + 1) * 485) / 8028) > Math.floor((index * 485) / 8028);
    return (
      isDatabase
        ? { ...row, type: 'database', fields: {} }
        : { ...row, type: 'page' }
    ) as LocalNode;
  });
  const nodes = createCollection(
    localOnlyCollectionOptions<LocalNode>({
      getKey: (node) => node.id,
      defaultIndexType: BasicIndex,
      autoIndex: 'eager',
      initialData: [space, parent, ...rows],
    })
  );
  fixture.nodes = nodes;
  fixture.metadata = createCollection(
    localOnlyCollectionOptions<Metadata>({
      getKey: (item) => `${item.namespace}:${item.key}`,
      initialData: customOrder
        ? [
            {
              namespace: 'sidebar-hidden:member:space',
              key: idAt(1),
              value: 'true',
              createdAt: common.createdAt,
              updatedAt: null,
            },
          ]
        : [],
    })
  );
  return { idAt, nodes, space };
};

const mountedChildren = () =>
  screen
    .getAllByRole('link')
    .filter((link) => link.getAttribute('href')?.startsWith('/row-'));

it('hides a cached channel while keeping an ordinary page in the same Space', async () => {
  const { nodes, space } = branchFixture(1);
  nodes.insert({
    id: 'cached-channel',
    rootId: space.id,
    parentId: space.id,
    name: 'Previously synced channel',
    type: 'channel',
    createdAt: space.createdAt,
    createdBy: space.createdBy,
    serverRevision: '1',
    localRevision: '1',
  } as LocalNode);
  const tree = (chatEnabled: boolean) => (
    <ServerContext.Provider
      value={
        { attributes: { chatEnabled } } as ContextType<typeof ServerContext>
      }
    >
      <SpaceSidebarItem space={space} />
    </ServerContext.Provider>
  );
  const { rerender } = render(tree(true));
  expect(
    await screen.findByText('Previously synced channel')
  ).toBeInTheDocument();
  rerender(tree(false));
  expect(
    screen.queryByText('Previously synced channel')
  ).not.toBeInTheDocument();
  expect(screen.getByRole('link', { name: /Wide page/ })).toBeInTheDocument();
  expect(nodes.get('cached-channel')).toBeDefined();
});

it(
  'bounds the mounted rows and live subscriptions when expanding 8,028 siblings',
  { timeout: 20_000 },
  async () => {
    const { idAt, nodes, space } = branchFixture(8028);
    render(<SpaceSidebarItem space={space} />);
    const expand = await screen.findByRole('button', {
      name: 'Expand Wide page',
    });
    expect(mountedChildren()).toHaveLength(0);
    expect(nodes.subscriberCount).toBe(2);

    fireEvent.click(expand);
    expect(
      await screen.findByRole('link', { name: idAt(0) })
    ).toBeInTheDocument();
    expect(mountedChildren()).toHaveLength(40);
    expect(screen.getByText('1–40 of 8028')).toBeInTheDocument();
    expect(
      screen.queryByRole('link', { name: idAt(40) })
    ).not.toBeInTheDocument();
    expect(nodes.subscriberCount).toBe(42);

    fireEvent.click(screen.getByRole('button', { name: 'Next items' }));
    expect(await screen.findByText('41–80 of 8028')).toBeInTheDocument();
    expect(mountedChildren()).toHaveLength(40);
    expect(
      screen.queryByRole('link', { name: idAt(0) })
    ).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: idAt(40) })).toBeInTheDocument();
    await waitFor(() => expect(nodes.subscriberCount).toBe(42));

    fireEvent.click(screen.getByRole('button', { name: 'Collapse Wide page' }));
    await waitFor(() => {
      expect(mountedChildren()).toHaveLength(0);
      expect(nodes.subscriberCount).toBe(2);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Expand Wide page' }));
    expect(await screen.findByText('1–40 of 8028')).toBeInTheDocument();
  }
);

it('lists the pages of a folder, and reads none of its files', async () => {
  const { idAt, nodes, space } = branchFixture(90);
  nodes.update('wide-page', (draft) => {
    Object.assign(draft, { type: 'folder' });
  });
  nodes.insert({
    ...nodes.get(idAt(0))!,
    id: 'a-file',
    name: 'File',
    type: 'file',
  } as LocalNode);
  render(<SpaceSidebarItem space={space} />);
  fireEvent.click(
    await screen.findByRole('button', { name: 'Expand Wide page' })
  );
  expect(await screen.findByText('1–40 of 90')).toBeInTheDocument();
  expect(screen.queryByText('File')).not.toBeInTheDocument();
});

it('keeps saved ordering and visibility, and reorders against off-page siblings', async () => {
  const { idAt, space } = branchFixture(82, true);
  const executeMutation = vi.fn(async () => ({ success: true, output: {} }));
  vi.stubGlobal('colanode', { executeMutation });
  render(<SpaceSidebarItem space={space} />);
  fireEvent.click(
    await screen.findByRole('button', { name: 'Expand Wide page' })
  );
  expect(await screen.findByText('1–40 of 81')).toBeInTheDocument();
  expect(mountedChildren()[0]).toHaveTextContent(idAt(81));
  expect(screen.queryByRole('link', { name: idAt(1) })).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Next items' }));
  expect(await screen.findByText('41–80 of 81')).toBeInTheDocument();
  expect(mountedChildren()[0]).toHaveTextContent(idAt(40));
  fireEvent.contextMenu(mountedChildren()[0]!);
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Move up' }));
  expect(executeMutation).toHaveBeenCalledWith({
    type: 'space.child.reorder',
    userId: 'member',
    spaceId: 'space',
    parentId: 'wide-page',
    childId: idAt(40),
    after: idAt(38),
  });

  fireEvent.click(screen.getByRole('button', { name: 'Next items' }));
  expect(await screen.findByText('81–81 of 81')).toBeInTheDocument();
  expect(mountedChildren()).toHaveLength(1);
  expect(screen.getByRole('button', { name: 'Next items' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Previous items' }));
  expect(await screen.findByText('41–80 of 81')).toBeInTheDocument();
});

it('bounds direct Space children and excludes non-sidebar nodes from the window', async () => {
  const { idAt, nodes, space } = branchFixture(0);
  const base = {
    rootId: space.id,
    parentId: space.id,
    createdBy: space.createdBy,
    createdAt: space.createdAt,
  };
  const folders = Array.from({ length: 42 }, (_, index) => ({
    ...base,
    id: idAt(index),
    name: idAt(index),
    type: 'folder' as const,
  }));
  nodes.insert([
    ...folders,
    {
      ...base,
      id: 'a-record',
      type: 'record',
      name: 'Non-sidebar node',
      fields: {},
    },
  ] as LocalNode[]);

  render(<SpaceSidebarItem space={space} />);
  expect(await screen.findByText('1–40 of 43')).toBeInTheDocument();
  expect(mountedChildren()).toHaveLength(40);
  expect(screen.queryByText('Non-sidebar node')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Next items' }));
  expect(await screen.findByText('41–43 of 43')).toBeInTheDocument();
  expect(mountedChildren()).toHaveLength(2);
  expect(screen.getByRole('link', { name: 'Wide page' })).toBeInTheDocument();
});

it('shows where the open page is, and lets the reader fold it away again', async () => {
  const { idAt, nodes, space } = branchFixture(90);
  const scrolled = vi.fn();
  HTMLElement.prototype.scrollIntoView = function () {
    scrolled(this.textContent);
  };
  const Open = ({ path }: { path: LocalNode[] }) => {
    usePublishNodePath(path, true);
    return null;
  };
  const wide = nodes.get('wide-page')!;
  const tree = (...path: LocalNode[]) => (
    <ActiveNodePathProvider>
      <SpaceSidebarItem space={space} />
      <Open path={[space, wide, ...path]} />
    </ActiveNodePathProvider>
  );
  const current = () =>
    [...document.querySelectorAll('.sidebar-current')].map(
      (row) => row.textContent
    );

  // The 86th of 90 is in the third part of the list.
  const { rerender } = render(tree(nodes.get(idAt(85))!));
  expect(await screen.findByText('81–90 of 90')).toBeInTheDocument();
  await waitFor(() => expect(current()).toEqual([idAt(85)]));
  expect(scrolled).toHaveBeenCalledWith(idAt(85));

  fireEvent.click(screen.getByRole('button', { name: 'Previous items' }));
  expect(await screen.findByText('41–80 of 90')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Collapse Wide page' }));
  await waitFor(() => expect(mountedChildren()).toHaveLength(0));

  // Opening a neighbour shows it again.
  rerender(tree(nodes.get(idAt(3))!));
  expect(await screen.findByText('1–40 of 90')).toBeInTheDocument();
  await waitFor(() => expect(current()).toEqual([idAt(3)]));

  // A row of a database is not listed, so its database stands for it.
  const database = { ...wide, id: idAt(3), type: 'database' } as LocalNode;
  nodes.update(idAt(3), (draft) => {
    Object.assign(draft, { type: 'database', fields: {} });
  });
  rerender(
    tree(database, { ...wide, id: 'a-row', type: 'record' } as LocalNode)
  );
  await waitFor(() => expect(current()).toEqual([idAt(3)]));

  // So is a folder for its files, but not for its pages.
  const folder = { ...wide, type: 'folder' } as LocalNode;
  nodes.update(wide.id, (draft) => {
    Object.assign(draft, { type: 'folder' });
  });
  const inFolder = (node: object) => (
    <ActiveNodePathProvider>
      <SpaceSidebarItem space={space} />
      <Open path={[space, folder, { ...wide, ...node } as LocalNode]} />
    </ActiveNodePathProvider>
  );
  rerender(inFolder({ id: 'a-file', type: 'file' }));
  await waitFor(() => expect(current()).toEqual(['Wide page']));
  rerender(inFolder({ id: idAt(5) }));
  await waitFor(() => expect(current()).toEqual([idAt(5)]));
});
