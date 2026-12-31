import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { generateId, IdType } from '@colanode/core';
import {
  LibraryMoves,
  NoLibraryMoves,
} from '@colanode/ui/components/pages/library-moves';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

import { FakeLibraryMoves } from '../helpers/library-moves';
import { TransferWorkspace } from '../helpers/transfer-workspace';

const mocks = vi.hoisted(() => ({ spaces: [] as { id: string }[] }));
vi.mock('@tanstack/react-db', async (original) => ({
  ...(await original<object>()),
  useLiveQuery: () => ({ data: mocks.spaces, isLoading: false }),
}));

const space = (id: string, name: string, collaborators: object) => ({
  id,
  rootId: id,
  type: 'space',
  name,
  collaborators,
});
const nia = { id: 'nia', name: 'Nia', email: 'nia@x.test' };

let target: TransferWorkspace;
let moves: FakeLibraryMoves;
let maxFileSize: string;

const connect = () => {
  target.connect();
  const query = window.colanode.executeQuery;
  window.colanode.executeQuery = (async (input: { type: string }) => {
    if (input.type === 'workspace.list')
      return [{ userId: 'me', accountId: 'account', maxFileSize }];
    if (input.type === 'group.target')
      return { groups: [], grants: [{ groupId: 'g', name: 'Design' }] };
    return query(input as never);
  }) as typeof query;
};
const open = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WorkspaceContext.Provider
        value={
          {
            userId: 'me',
            accountId: 'account',
            workspaceId: 'new',
            groupRoles: {},
            collections: { nodes: new Map() },
          } as never
        }
      >
        <LibraryMoves />
      </WorkspaceContext.Provider>
    </QueryClientProvider>
  );

beforeEach(async () => {
  const source = new TransferWorkspace('old', 'http://tauri.localhost', [
    { id: 'owner', name: 'Just me', email: 'library@x.test' },
  ]);
  const other = source.create(IdType.Page, {
    type: 'page',
    parentId: 'space',
    name: 'Private plans',
  });
  const root = source.create(IdType.Page, {
    type: 'page',
    parentId: 'space',
    name: 'Notes',
  });
  const file = source.addFile(root, 'large.bin', 'twelve bytes');
  const line = generateId(IdType.Block);
  source.setBody(root, {
    [line]: {
      id: line,
      type: 'paragraph',
      parentId: root,
      index: 'a0',
      content: [
        {
          type: 'text',
          text: 'see',
          marks: [
            {
              type: 'link',
              attrs: { href: `http://tauri.localhost/old/${other}` },
            },
          ],
        },
      ],
    },
    [file]: { id: file, type: 'file', parentId: root, index: 'a1' },
  });
  const field = generateId(IdType.Field);
  const database = source.create(IdType.Database, {
    type: 'database',
    parentId: root,
    name: 'Tasks',
    fields: {
      [field]: { id: field, type: 'collaborator', name: 'Who', index: 'a0' },
    },
  });
  source.create(IdType.Record, {
    type: 'record',
    parentId: database,
    databaseId: database,
    name: 'Paint',
    fields: { [field]: { type: 'string_array', value: ['owner'] } },
  });
  moves = new FakeLibraryMoves((await source.export(root)).bytes);
  target = new TransferWorkspace('new', 'https://new.example.test', [nia]);
  maxFileSize = '1000';
  mocks.spaces = [
    space('team', 'Team', { me: 'admin', nia: 'viewer' }),
    space('read', 'Read only', { me: 'viewer' }),
  ];
  connect();
  window.tsuzunowaMoves = moves;
});
afterEach(() => {
  cleanup();
  delete window.tsuzunowaMoves;
});

it('shows nothing in a browser', () => {
  delete window.tsuzunowaMoves;
  expect(open().container).toBeEmptyDOMElement();
});

it('says that no page can be moved to a workspace read on demand', () => {
  render(<NoLibraryMoves />);
  expect(moves.receiving).toBe(false);
});
it('says what it means, and moves with one press', async () => {
  open();
  expect(moves.receiving).toBe(true);
  await screen.findByText('Nia');
  expect(screen.getByText('Design')).toBeVisible();
  expect(
    screen.getByText(
      'Links to pages that stay in the device workspace become text. (1)'
    )
  ).toBeVisible();
  // Only the space where pages can be added is offered.
  expect(screen.queryByText('Read only')).toBeNull();
  expect(target.nodes.size).toBe(0);
  fireEvent.click(screen.getByRole('button', { name: 'Move' }));
  await screen.findByText('Everything is here.', {}, { timeout: 5_000 });
  expect(moves.result).toBe('received');
  // The owner of the library is whoever moves the pages.
  const row = [...target.nodes.values()].find((node) => node.type === 'record');
  expect(Object.values(row!.fields)).toEqual([
    { type: 'string_array', value: ['me'] },
  ]);
  expect(JSON.stringify([...target.bodies])).not.toContain('tauri.localhost');
  expect(screen.getByRole('link', { name: 'Open' })).toHaveAttribute(
    'href',
    expect.stringContaining('/new/')
  );
});

it('says when the readers could not be looked up, and looks again', async () => {
  const query = window.colanode.executeQuery;
  let isAway = true;
  window.colanode.executeQuery = (async (input: { type: string }) => {
    if (input.type === 'group.target' && isAway) throw new Error('No answer.');
    return query(input as never);
  }) as typeof query;
  open();
  await screen.findByText(/This could not be checked/);
  expect(screen.queryByText(/Only those who manage the space/)).toBeNull();
  isAway = false;
  await screen.findByText('Design', {}, { timeout: 8_000 });
  expect(screen.queryByText(/This could not be checked/)).toBeNull();
}, 15_000);
it('does not start when an attachment is too large', async () => {
  maxFileSize = '5';
  open();
  await screen.findByText(/large\.bin/);
  expect(screen.getByRole('button', { name: 'Move' })).toBeDisabled();
});

it('goes on without a question after it was closed', async () => {
  const first = open();
  await screen.findByText('Nia');
  const isCancelled = moves.isCancelled;
  let answer = () => {};
  moves.isCancelled = () =>
    new Promise((resolve) => (answer = () => resolve(false)));
  fireEvent.click(screen.getByRole('button', { name: 'Move' }));
  await waitFor(() => expect(moves.progress).not.toBeNull());
  first.unmount();
  moves.isCancelled = isCancelled;
  open();
  // The first one gives up its turn as soon as it sees that it was closed.
  answer();
  await screen.findByText('Everything is here.', {}, { timeout: 5_000 });
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('names what is missing, keeps the library as it is, and tries again', async () => {
  open();
  await screen.findByText('Nia');
  target.refuse = (input) =>
    input.type === 'file.create' ? 'No room left.' : undefined;
  fireEvent.click(screen.getByRole('button', { name: 'Move' }));
  await screen.findByText(/No room left/, {}, { timeout: 5_000 });
  expect(moves.result).toBeNull();
  target.refuse = () => undefined;
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByText('Everything is here.', {}, { timeout: 5_000 });
});

it('takes back what it wrote when it is cancelled', async () => {
  open();
  await screen.findByText('Nia');
  target.refuse = (input) =>
    input.type === 'file.create' ? 'No room left.' : undefined;
  fireEvent.click(screen.getByRole('button', { name: 'Move' }));
  await screen.findByText(/No room left/, {}, { timeout: 5_000 });
  expect(target.nodes.size).toBeGreaterThan(0);
  // The library drops the file as soon as the move is cancelled.
  moves.readFile = async () => {
    throw new Error('Gone.');
  };
  fireEvent.click(screen.getByRole('button', { name: 'Cancel the move' }));
  await waitFor(() => expect(moves.cleaned).toBe(true));
  expect(target.nodes.size).toBe(0);
});

it('waits for the account that began it', async () => {
  moves.progress = JSON.stringify({
    version: 1,
    userId: 'somebody',
    workspaceId: 'new',
    parentId: 'team',
    people: {},
    icons: {},
    root: { id: 'x', name: 'Notes' },
    ids: ['x'],
    begun: 0,
  });
  open();
  await screen.findByText(/Another account began this move/);
  expect(target.nodes.size).toBe(0);
});
