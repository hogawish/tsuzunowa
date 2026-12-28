import {
  createCollection,
  localOnlyCollectionOptions,
} from '@tanstack/react-db';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

import type { LocalFolderNode, LocalNode } from '@colanode/client/types';
import { FolderAddMenu } from '@colanode/ui/components/folders/folder-add-menu';
import { FolderItems } from '@colanode/ui/components/folders/folder-items';
import { ArchivesContext } from '@colanode/ui/contexts/archives';

const fixture = vi.hoisted(() => ({ nodes: null as unknown }));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({
    userId: 'me',
    collections: { nodes: fixture.nodes },
  }),
}));
vi.mock('@colanode/ui/components/ui/link', () => ({
  Link: ({
    params,
    children,
  }: {
    params: { nodeId: string };
    children: ReactNode;
  }) => <a href={`/${params.nodeId}`}>{children}</a>,
}));
vi.mock('@colanode/ui/components/avatars/avatar', () => ({
  Avatar: () => null,
}));
vi.mock('@colanode/ui/components/pages/page-create-dialog', () => ({
  PageCreateDialog: (props: object) => <p>{JSON.stringify(props)}</p>,
}));

const folder = {
  id: 'folder',
  type: 'folder',
  name: 'Files',
  parentId: 'space',
  rootId: 'space',
} as LocalFolderNode;

const show = (items: object[], children = {}) => {
  const base = { rootId: 'space', parentId: folder.id };
  fixture.nodes = createCollection(
    localOnlyCollectionOptions<LocalNode>({
      getKey: (node) => node.id,
      initialData: [
        { id: 'space', rootId: 'space', type: 'space', name: 'Old', children },
        folder,
        ...items.map((item) => ({ ...base, ...item })),
      ] as LocalNode[],
    })
  );
  render(<FolderItems folder={folder} />);
};
const names = () =>
  screen.queryAllByRole('link').map((link) => link.textContent);

it('lists the pages, databases and folders of a folder in the order of the sidebar', async () => {
  show(
    [
      { id: 'a', type: 'page', name: 'Alpha' },
      { id: 'b', type: 'database', name: 'Tasks', fields: {} },
      { id: 'c', type: 'folder', name: 'Plans' },
      { id: 'd', type: 'file', name: 'photo.png' },
      { id: 'e', type: 'page', name: 'Below', parentId: 'c' },
    ],
    { c: { id: 'c', index: 'Zz' } }
  );
  await screen.findByText('Alpha');
  expect(names()).toEqual(['Plans', 'Alpha', 'Tasks']);
});

it('shows a hundred at a time', async () => {
  show(
    Array.from({ length: 250 }, (_, index) => ({
      id: `p${String(index).padStart(3, '0')}`,
      type: 'page',
      name: `Page ${index}`,
    }))
  );
  fireEvent.click(await screen.findByText('Show more (150)'));
  expect(names()).toHaveLength(200);
  fireEvent.click(screen.getByText('Show more (50)'));
  expect(names()).toHaveLength(250);
  expect(screen.queryByText(/Show more/)).toBeNull();
});

it('leaves out what is archived until it is restored', async () => {
  const list = (archived: string[]) => (
    <ArchivesContext.Provider
      value={
        new Map(archived.map((id) => [id, { rootId: 'space', at: '', by: '' }]))
      }
    >
      <FolderItems folder={folder} />
    </ArchivesContext.Provider>
  );
  show([
    { id: 'a', type: 'page', name: 'Alpha' },
    { id: 'c', type: 'folder', name: 'Plans' },
  ]);
  cleanup();
  const { rerender } = render(list(['c']));
  await screen.findByText('Alpha');
  expect(names()).toEqual(['Alpha']);
  rerender(list([]));
  expect(names()).toEqual(['Alpha', 'Plans']);
});

it('makes new items in the folder, not at the top of the Space', async () => {
  show([]);
  render(<FolderAddMenu folder={folder} />);
  fireEvent.keyDown(screen.getByRole('button', { name: 'Add' }), {
    key: 'Enter',
  });
  const menu = within(await screen.findByRole('menu'));
  expect(
    menu.getAllByRole('menuitem').map((item) => item.textContent?.trim())
  ).toEqual(['Page', 'Database', 'Folder']);
  fireEvent.click(menu.getByText('Page'));
  expect(
    await screen.findByText(/"spaceId":"space","parentId":"folder"/)
  ).toBeInTheDocument();
});
