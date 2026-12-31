import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  capability: {} as object,
  joined: [] as object[],
  enabled: true,
  own: [] as object[],
  waiting: [] as object[],
  history: [] as object[],
  sent: [] as object[],
  refusal: '',
  navigate: vi.fn(),
}));

vi.mock('@colanode/ui/collections', () => ({ collections: {} }));
vi.mock('@tanstack/react-db', async (original) => ({
  ...(await original<object>()),
  // The workspaces, and for whoever reads one server, that server.
  useLiveQuery: () => ({
    data: Object.assign([...state.joined], {
      domain: 'server.example',
      attributes: {},
    }),
  }),
}));
vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<object>()),
  useRouter: () => ({
    navigate: state.navigate,
    history: { back: vi.fn(), canGoBack: () => true },
  }),
}));

import type {
  AdministeredWorkspaceRequest,
  WorkspaceRequest as Request,
} from '@colanode/core';
import { WorkspaceRequests } from '@colanode/ui/components/accounts/workspace-requests';
import { WorkspaceCreate } from '@colanode/ui/components/workspaces/workspace-create';
import { WorkspaceRequest } from '@colanode/ui/components/workspaces/workspace-request';

const request = (values: Partial<Request> = {}): Request => ({
  id: 'one',
  name: 'Shooting',
  purpose: 'Plans of the next shooting',
  contents: null,
  allowed: null,
  state: 'waiting',
  reason: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  decidedAt: null,
  endedAt: null,
  expiresAt: null,
  workspaceId: null,
  ...values,
});
const administered = (
  values: Partial<AdministeredWorkspaceRequest> = {}
): AdministeredWorkspaceRequest => ({
  ...request(),
  account: { id: 'cara', name: 'Cara', email: 'cara@example.com' },
  decidedBy: null,
  endedBy: null,
  ...values,
});
const page = (items: object[]) => ({
  enabled: state.enabled,
  waiting: state.waiting.length,
  items: state.enabled ? items : [],
  nextCursor: null,
});

const show = (element: React.ReactElement) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      {element}
    </QueryClientProvider>
  );

beforeEach(() => {
  Object.assign(state, {
    capability: { createWorkspace: false, requestWorkspace: true },
    joined: [],
    enabled: true,
    own: [],
    waiting: [],
    history: [],
    sent: [],
    refusal: '',
  });
  window.colanode = {
    executeQuery: vi.fn(
      async (input: { type: string; list?: string; management?: boolean }) => {
        if (input.type === 'creation.capability')
          return input.management ? false : state.capability;
        if (input.type === 'workspace.requests.own') return state.own;
        if (input.type === 'workspace.requests')
          return page(input.list === 'history' ? state.history : state.waiting);
        throw new Error('Not part of this test');
      }
    ),
    executeMutation: vi.fn(async (input: object) => {
      state.sent.push(input);
      return state.refusal
        ? {
            success: false,
            error: { code: 'api_error', message: state.refusal },
          }
        : { success: true, output: { success: true } };
    }),
  } as never;
});
afterEach(cleanup);

const write = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const press = (name: string) =>
  fireEvent.click(screen.getByRole('button', { name }));

it('asks for a workspace with a name and what it is for', async () => {
  show(<WorkspaceRequest accountId="account" />);
  await screen.findByLabelText('What is it for?');
  press('Ask');
  expect(screen.getByRole('alert')).toBeVisible();
  expect(state.sent).toEqual([]);

  write('Name', ' Shooting ');
  write('What is it for?', 'Plans');
  state.own = [request()];
  press('Ask');
  await screen.findByText(/Waiting for a server administrator/);
  expect(state.sent).toEqual([
    {
      type: 'workspace.request',
      accountId: 'account',
      action: 'ask',
      request: { name: 'Shooting', purpose: 'Plans' },
    },
  ]);

  state.own = [request({ state: 'withdrawn' })];
  press('Withdraw');
  await screen.findByRole('button', { name: 'Ask' });
  expect(state.sent.at(-1)).toMatchObject({
    action: 'withdraw',
    requestId: 'one',
  });
});

it('shows why a request came back, and keeps what was written', async () => {
  state.own = [request({ state: 'returned', reason: 'Please say for whom.' })];
  show(<WorkspaceRequest accountId="account" />);
  expect(await screen.findByText('Please say for whom.')).toBeVisible();
  expect(screen.getByLabelText('Name')).toHaveValue('Shooting');
  write('What is it for?', 'Plans for the camera team');
  state.refusal = 'This has been asked for already.';
  press('Ask');
  expect(await screen.findByText(state.refusal)).toBeVisible();
  // Nothing that was written is lost.
  expect(screen.getByLabelText('What is it for?')).toHaveValue(
    'Plans for the camera team'
  );
});

it('opens the workspace that was approved', async () => {
  state.own = [request({ state: 'done', workspaceId: 'studio' })];
  state.joined = [{ userId: 'user', workspaceId: 'studio' }];
  show(<WorkspaceRequest accountId="account" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Open' }));
  expect(state.navigate).toHaveBeenCalledWith({
    to: '/workspace/$userId',
    params: { userId: 'user' },
  });
  expect(screen.getByLabelText('Name')).toHaveValue('');
});

it('offers a request for a team workspace beside a personal one', async () => {
  state.capability = {
    createWorkspace: false,
    requestWorkspace: true,
    personalWorkspace: { used: 0, limit: 1 },
  };
  show(<WorkspaceCreate accountId="account" />);
  const kind = await screen.findByRole('combobox');
  expect(screen.queryByRole('button', { name: 'Ask' })).toBeNull();
  fireEvent.change(kind, { target: { value: 'team' } });
  expect(await screen.findByRole('button', { name: 'Ask' })).toBeVisible();
  expect(screen.getByRole('button', { name: 'Cancel' })).toBeVisible();
});

it('says whom to contact where the server takes no requests', async () => {
  state.capability = { createWorkspace: false };
  const cancel = vi.fn();
  show(<WorkspaceRequest accountId="account" onCancel={cancel} />);
  await waitFor(() => expect(window.colanode.executeQuery).toHaveBeenCalled());
  expect(screen.getByText(/Contact your server administrator/)).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Ask' })).toBeNull();
  press('Cancel');
  expect(cancel).toHaveBeenCalled();
});

it('changes nothing where nobody has to ask', async () => {
  state.capability = { createWorkspace: true };
  show(<WorkspaceCreate accountId="account" />);
  await screen.findByRole('button', { name: 'Create' });
  expect(screen.queryByRole('button', { name: 'Ask' })).toBeNull();
  cleanup();

  state.enabled = false;
  const { container } = show(<WorkspaceRequests accountId="account" />);
  await waitFor(() =>
    expect(window.colanode.executeQuery).toHaveBeenCalledWith(
      expect.objectContaining({ list: 'waiting' })
    )
  );
  expect(container).toBeEmptyDOMElement();
});

it('approves, or returns with a reason', async () => {
  state.waiting = [
    administered(),
    administered({
      id: 'two',
      name: 'Archive',
      contents: { sourceId: 'x', items: 1234, files: 5, bytes: 1024 * 1024 },
    }),
  ];
  show(<WorkspaceRequests accountId="account" />);
  const first = within(
    await screen.findByRole('article', { name: 'Shooting' })
  );
  expect(first.getByText(/cara@example.com/)).toBeVisible();
  const second = within(screen.getByRole('article', { name: 'Archive' }));
  expect(second.getByText(/1,234 pages and rows, 5 attachments/)).toBeVisible();

  fireEvent.click(first.getByRole('button', { name: 'Approve' }));
  await waitFor(() =>
    expect(state.sent).toEqual([
      {
        type: 'workspace.request.decide',
        accountId: 'account',
        requestId: 'one',
        action: 'approve',
      },
    ])
  );
  await waitFor(() =>
    expect(second.getByRole('button', { name: 'Return' })).toBeEnabled()
  );
  fireEvent.click(second.getByRole('button', { name: 'Return' }));
  expect(second.getByRole('button', { name: 'Return' })).toBeDisabled();
  write('Reason, shown to the person who asked', 'For whom?');
  fireEvent.click(second.getByRole('button', { name: 'Return' }));
  await waitFor(() =>
    expect(state.sent.at(-1)).toMatchObject({
      requestId: 'two',
      action: 'return',
      reason: 'For whom?',
    })
  );
});

it('keeps who decided, and takes back an approval that was not used', async () => {
  const decided = {
    decidedBy: { id: 'ann', name: 'Ann' },
    decidedAt: '2026-01-02T00:00:00.000Z',
  };
  state.history = [
    administered({ ...decided, state: 'approved' }),
    administered({ ...decided, id: 'two', state: 'done' }),
  ];
  show(<WorkspaceRequests accountId="account" />);
  expect(await screen.findAllByText(/decided by Ann/)).toHaveLength(2);
  // Only the one that was not used yet.
  press('Take back');
  write('Reason, shown to the person who asked', 'Not any more');
  press('Take back');
  await waitFor(() =>
    expect(state.sent).toMatchObject([
      { requestId: 'one', action: 'revoke', reason: 'Not any more' },
    ])
  );
});
