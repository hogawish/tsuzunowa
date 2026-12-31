import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  accounts: [] as { id: string; email: string; token: string }[],
}));
vi.mock('@colanode/ui/collections', () => ({
  collections: {
    accounts: {
      get: (id: string) => state.accounts.find((account) => account.id === id),
    },
  },
}));
vi.mock('@tanstack/react-db', async (original) => ({
  ...(await original<object>()),
  useLiveQuery: () => ({ data: state.accounts }),
}));

import type { WorkspaceMoveMutationInput } from '@colanode/client/mutations';
import type { RecordAttributes, WorkspaceRequest } from '@colanode/core';
import { WorkspaceMoves } from '@colanode/ui/components/workspaces/workspace-moves';

import type { FakeWorkspaceMoves } from '../helpers/library-moves';
import { TransferWorkspace } from '../helpers/transfer-workspace';
import { buildLibrary } from '../helpers/workspace-source';

let library: Awaited<ReturnType<typeof buildLibrary>>;
let moves: FakeWorkspaceMoves;
let target: TransferWorkspace;
let permission: string | undefined;
let requests: Partial<WorkspaceRequest>[];
let sent: WorkspaceMoveMutationInput[];
let asked: object[];
let maxFileSize: string | null;
/** What the server has of the move. */
let server: 'nothing' | 'hidden' | 'open';
let refuse: (input: WorkspaceMoveMutationInput) => object | undefined;

const connect = () => {
  target.connect();
  const { executeQuery, executeMutation } = window.colanode;
  window.colanode.executeQuery = (async (input: { type: string }) => {
    switch (input.type) {
      case 'creation.capability':
        return { createWorkspace: false, moveWorkspace: permission };
      case 'workspace.requests.own':
        return requests;
      case 'workspace.list':
        return [{ userId: 'mover', maxFileSize }];
      default:
        return executeQuery(input as never);
    }
  }) as typeof executeQuery;
  window.colanode.executeMutation = (async (input: { type: string }) => {
    if (input.type === 'workspace.request') {
      asked.push(input);
      return { success: true, output: { id: 'one' } };
    }
    if (input.type !== 'workspace.move') return executeMutation(input as never);
    const move = input as WorkspaceMoveMutationInput;
    sent.push(move);
    const refusal = refuse(move);
    if (refusal) return { success: true, output: refusal };
    if (move.action === 'cancel') server = 'nothing';
    else if (move.action === 'open') server = 'open';
    else if (move.resume && server === 'nothing')
      return { success: true, output: { state: 'gone' } };
    else server = 'hidden';
    return {
      success: true,
      output:
        move.action === 'cancel'
          ? { state: 'gone' }
          : { state: 'ready', workspaceId: target.id, userId: 'mover' },
    };
  }) as typeof executeMutation;
};
const open = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WorkspaceMoves />
    </QueryClientProvider>
  );
const press = (name: string) =>
  fireEvent.click(screen.getByRole('button', { name }));

const approved = {
  id: 'one',
  name: 'Shooting',
  purpose: 'Plans',
  state: 'approved' as const,
  contents: { sourceId: 'library', items: 5, files: 1, bytes: 11 },
  allowed: { items: 10, bytes: 100 },
};

beforeEach(async () => {
  library = await buildLibrary();
  moves = library.moves;
  target = new TransferWorkspace('new', 'https://new.example.test');
  state.accounts = [{ id: 'account', email: 'me@x.test', token: 'token' }];
  permission = 'free';
  requests = [];
  sent = [];
  asked = [];
  maxFileSize = null;
  server = 'nothing';
  refuse = () => undefined;
  connect();
  window.tsuzunowaMoves = moves;
});
afterEach(() => {
  cleanup();
  delete window.tsuzunowaMoves;
});

it('moves a whole library, and opens it once it is all there', async () => {
  open();
  await screen.findByRole('button', { name: 'Move' });
  expect(moves.receivingWorkspaces).toBe(true);
  expect(sent).toHaveLength(0);
  press('Move');
  const link = await screen.findByRole(
    'link',
    { name: 'Open' },
    { timeout: 10_000 }
  );
  expect(link.getAttribute('href')).toBe('/workspace/mover');
  expect(sent.map(({ action }) => action)).toEqual(['start', 'start', 'open']);
  expect(sent[0]).toMatchObject({
    sourceId: 'library',
    items: 5,
    bytes: 11,
    resume: false,
  });
  expect(sent[1]).toMatchObject({ resume: true });
  expect(server).toBe('open');
  expect(moves.isOpened).toBe(true);

  // Spaces, a page, a database and its row, each named to the library.
  const { nodes } = moves.received!;
  expect(Object.keys(nodes)).toHaveLength(5);
  expect(target.nodes.get(nodes[library.home]!)).toMatchObject({
    type: 'space',
    name: 'Home',
    description: 'What I write down',
    visibility: 'private',
    collaborators: { mover: 'admin' },
  });
  expect(target.nodes.get(nodes[library.empty]!)).toMatchObject({
    name: 'Empty',
  });
  expect(target.nodes.get(nodes[library.page]!)).toMatchObject({
    parentId: nodes[library.home],
  });
  // The only person of a library is whoever moves it.
  const row = [...target.nodes.values()].find(
    (node) => node.type === 'record'
  ) as RecordAttributes;
  expect(Object.values(row.fields)).toEqual([
    { type: 'string_array', value: ['mover'] },
  ]);
});

it('asks for an approval with nothing but the size', async () => {
  permission = 'ask';
  open();
  const name = await screen.findByLabelText('Name');
  expect((name as HTMLInputElement).value).toBe('My notes');
  fireEvent.change(screen.getByLabelText(/purpose|what/i), {
    target: { value: 'Plans of the team' },
  });
  press('Ask');
  await waitFor(() => expect(asked).toHaveLength(1));
  expect(asked[0]).toMatchObject({
    request: {
      name: 'My notes',
      purpose: 'Plans of the team',
      contents: { sourceId: 'library', items: 5, files: 1, bytes: 11 },
    },
  });
  expect(sent).toHaveLength(0);
});

it('uses the approval of this library, and of no other', async () => {
  permission = 'ask';
  requests = [
    { ...approved, id: 'other', contents: null },
    { ...approved, id: 'mine' },
  ];
  open();
  await screen.findByRole('button', { name: 'Move' });
  press('Move');
  await screen.findByRole('link', { name: 'Open' }, { timeout: 10_000 });
  expect(sent[0]).toMatchObject({ action: 'start', requestId: 'mine' });
});

it('asks again when there is more than was approved', async () => {
  permission = 'ask';
  requests = [{ ...approved, allowed: { items: 4, bytes: 100 } }];
  open();
  await screen.findByText(/more than what was approved/);
  expect(screen.queryByRole('button', { name: 'Move' })).toBeNull();
  press('Ask again');
  await screen.findByRole('button', { name: 'Ask' });
});

it('says so where nobody may create a workspace', async () => {
  permission = 'no';
  open();
  await screen.findByText(/cannot create a workspace/);
  expect(screen.queryByRole('button', { name: 'Move' })).toBeNull();
});

it('goes on after the window was closed, without a second workspace', async () => {
  moves.isQuick = false;
  const first = open();
  await screen.findByRole('button', { name: 'Move' });
  press('Move');
  await screen.findByText(/Waiting for the/);
  first.unmount();
  moves.state = 'ready';
  open();
  await screen.findByRole('link', { name: 'Open' }, { timeout: 10_000 });
  const starts = sent.filter(({ action }) => action === 'start');
  expect(starts.map((input) => 'resume' in input && input.resume)).toEqual([
    false,
    true,
  ]);
});

it('only opens it when that is all that is left', async () => {
  refuse = ({ action }) =>
    action === 'open' ? { state: 'refused', message: 'Not now.' } : undefined;
  const first = open();
  await screen.findByRole('button', { name: 'Move' });
  press('Move');
  await screen.findByText('Not now.', undefined, { timeout: 10_000 });
  expect(moves.isOpened).toBe(false);
  first.unmount();
  sent = [];
  refuse = () => undefined;
  open();
  await screen.findByRole('link', { name: 'Open' });
  expect(sent.map(({ action }) => action)).toEqual(['open']);
});

it('says who stopped it, and leaves the library as it was', async () => {
  moves.isQuick = false;
  const first = open();
  await screen.findByRole('button', { name: 'Move' });
  press('Move');
  await screen.findByText(/Waiting for the/);
  first.unmount();
  moves.state = 'ready';
  server = 'nothing';
  requests = [{ ...approved, state: 'revoked', reason: 'Too early' }];
  open();
  await screen.findByText(/stopped it: Too early/);
  expect(target.nodes.size).toBe(0);
  press('Cancel the move');
  await waitFor(() => expect(moves.cleaned).toBe(true));
  expect(moves.received).toBeNull();
});

it('says who stopped it while it was being written', async () => {
  const { executeMutation } = window.colanode;
  window.colanode.executeMutation = (async (input: { type: string }) => {
    if (input.type !== 'node.create') return executeMutation(input as never);
    server = 'nothing';
    requests = [{ ...approved, state: 'revoked', reason: 'Too large' }];
    return {
      success: false,
      error: { code: 'unknown', message: 'Something went wrong.' },
    };
  }) as typeof executeMutation;
  open();
  await screen.findByRole('button', { name: 'Move' });
  press('Move');
  await screen.findByText(/stopped it: Too large/, undefined, {
    timeout: 10_000,
  });
  expect(screen.queryByText(/Something went wrong/)).toBeNull();
  expect(moves.received).toBeNull();
});

it('names an attachment the server does not take before it writes', async () => {
  maxFileSize = '5';
  open();
  await screen.findByRole('button', { name: 'Move' });
  press('Move');
  await screen.findByText(/photo\.bin/, undefined, { timeout: 10_000 });
  expect(target.nodes.size).toBe(0);
  expect(moves.result).toBeNull();
});

it('removes all of it at once when it is cancelled in the library', async () => {
  moves.isQuick = false;
  const first = open();
  await screen.findByRole('button', { name: 'Move' });
  press('Move');
  await screen.findByText(/Waiting for the/);
  first.unmount();
  moves.result = 'cancelled';
  await act(async () => void open());
  await waitFor(() => expect(moves.cleaned).toBe(true));
  expect(sent.at(-1)).toMatchObject({ action: 'cancel' });
  expect(server).toBe('nothing');
});

it('leaves alone what another account began', async () => {
  moves.isQuick = false;
  const first = open();
  await screen.findByRole('button', { name: 'Move' });
  press('Move');
  await screen.findByText(/Waiting for the/);
  first.unmount();
  state.accounts = [{ id: 'else', email: 'else@x.test', token: 'token' }];
  sent = [];
  open();
  await screen.findByText(/Another account began this move/);
  expect(sent).toHaveLength(0);
});
