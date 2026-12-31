import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { WorkspaceCreate } from '@colanode/ui/components/workspaces/workspace-create';
import { deviceWorkspace } from '@colanode/ui/lib/workspace-names';

const state = vi.hoisted(() => ({
  url: undefined as string | undefined,
  workspaces: [] as { userId: string; localAvailable: boolean }[],
}));

vi.mock('@tanstack/react-router', () => ({
  useRouter: () => ({
    history: { canGoBack: () => true, back: () => {} },
    navigate: () => {},
  }),
}));
vi.mock('@tanstack/react-db', () => ({
  eq: () => true,
  // The workspaces are a list, and the server is a single row.
  useLiveQuery: (build: (q: unknown) => unknown) => {
    let isOne = false;
    const query: Record<string, () => unknown> = {};
    for (const name of ['from', 'innerJoin', 'where', 'select'])
      query[name] = () => query;
    query.findOne = () => {
      isOne = true;
      return query;
    };
    build(query);
    return {
      data: isOne
        ? {
            domain: 'notes.example.com',
            attributes: { desktopApp: state.url && { url: state.url } },
          }
        : state.workspaces,
    };
  },
}));
vi.mock('@colanode/ui/collections', () => ({ collections: {} }));
vi.mock(
  '@colanode/ui/components/accounts/workspace-creation-management',
  () => ({ WorkspaceCreationManagement: () => null })
);
vi.mock('@colanode/ui/components/workspaces/workspace-request', () => ({
  WorkspaceRequest: () => <section aria-label="Workspace request" />,
}));
vi.mock('@colanode/ui/components/workspaces/workspace-form', () => ({
  WorkspaceForm: () => <input aria-label="Name" />,
}));

const show = async (createWorkspace: boolean, more = {}) => {
  window.colanode = {
    executeQuery: async () => ({ createWorkspace, ...more }),
  } as never;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WorkspaceCreate accountId="a" />
    </QueryClientProvider>
  );
  await screen.findByRole('heading', { level: 1 });
};
const device = () => screen.queryByRole('radio', { name: deviceWorkspace.one });
const server = () => screen.queryByRole('radio', { name: 'Server workspace' });
const request = () =>
  screen.queryByRole('region', { name: 'Workspace request' });
const open = () => screen.queryByRole('link', { name: 'Open the app' });

beforeEach(() => {
  state.url = 'https://example.com/app';
  state.workspaces = [{ userId: 'u', localAvailable: true }];
  vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Windows NT 10.0)' });
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete window.tsuzunowaMoves;
});

it('starts with the server for those who can create one there', async () => {
  await show(true);
  expect(server()).toBeChecked();
  expect(screen.getByLabelText('Name')).toBeInTheDocument();
  expect(screen.getByText('notes.example.com')).toBeInTheDocument();
  expect(open()).toBeNull();
  fireEvent.click(device()!);
  expect(open()).toHaveAttribute('href', 'tsuzunowa:start');
  expect(screen.queryByLabelText('Name')).toBeNull();
});

it('starts with the device for those who cannot', async () => {
  await show(false);
  expect(device()).toBeChecked();
  expect(open()).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Get it' })).toHaveAttribute(
    'href',
    'https://example.com/app'
  );
  expect(screen.queryByText(/has to approve/)).toBeNull();
  fireEvent.click(server()!);
  expect(request()).toBeInTheDocument();
  expect(open()).toBeNull();
});

it('says that a request is approved only where the server takes one', async () => {
  await show(false, { requestWorkspace: true });
  expect(screen.getByText(/has to approve/)).toBeInTheDocument();
});

it('lets a person sign out only while there is no workspace to do it in', async () => {
  const signOut = () => screen.queryByRole('button', { name: 'Sign out' });
  await show(true);
  expect(signOut()).toBeNull();
  cleanup();
  state.workspaces = [];
  await show(true);
  expect(signOut()).toBeInTheDocument();
  cleanup();
  await show(false);
  expect(signOut()).toBeInTheDocument();
});

it('offers no app where nobody hands it out', async () => {
  state.url = undefined;
  await show(true);
  expect(device()).toBeNull();
  expect(screen.getByLabelText('Name')).toBeInTheDocument();
});

it('leaves a way on where nobody hands out the app', async () => {
  state.url = undefined;
  await show(false);
  expect(open()).toBeNull();
  expect(request()).toBeInTheDocument();
});

it('needs no address for the app inside the app', async () => {
  state.url = undefined;
  window.tsuzunowaMoves = {} as never;
  await show(false);
  expect(open()).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'Get it' })).toBeNull();
});

it('has no button that opens nothing outside of Windows', async () => {
  vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Macintosh)' });
  await show(false);
  expect(open()).toBeNull();
  expect(screen.getByText(/app for Windows/)).toBeInTheDocument();
});

it('shows the way to the app to those who wait for an invitation', async () => {
  state.workspaces = [];
  await show(false);
  expect(screen.getByText(/Waiting for a workspace/)).toBeInTheDocument();
  expect(open()).toBeInTheDocument();
});

it('lets those who wait for an invitation ask, where the server takes it', async () => {
  state.workspaces = [];
  state.url = undefined;
  await show(false, { requestWorkspace: true });
  expect(screen.getByText(/Waiting for a workspace/)).toBeInTheDocument();
  expect(request()).toBeInTheDocument();
});

it('leaves out the request for them where the server takes none', async () => {
  state.workspaces = [];
  await show(false);
  expect(request()).toBeNull();
});

it('takes a request for a team workspace beside a personal one', async () => {
  const personalWorkspace = { used: 0, limit: 1 };
  await show(false, { requestWorkspace: true, personalWorkspace });
  expect(screen.getByLabelText('Name')).toBeInTheDocument();
  expect(request()).toBeNull();
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'team' } });
  expect(request()).toBeInTheDocument();
  expect(screen.queryByLabelText('Name')).toBeNull();
});

it('has no team to pick where the server takes no request', async () => {
  await show(false, { personalWorkspace: { used: 0, limit: 1 } });
  expect(screen.getByRole('option', { name: 'Team' })).toBeDisabled();
});
