import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

import type { BrowserStorageUsage } from '@colanode/client/types';
import type { ServerBrowserStorage } from '@colanode/core';
import { ServerBrowserStorageSettings } from '@colanode/ui/components/accounts/server-browser-storage-settings';
import { BrowserStorageContainer } from '@colanode/ui/components/app/browser-storage-container';

const MB = 1024 * 1024;
const state = vi.hoisted(() => ({
  app: { type: 'web' },
  server: {
    name: 'Example',
    domain: 'one.example.com',
    attributes: {} as {
      browserStorage?: unknown;
      scopedDocumentSync?: boolean;
    },
  },
  choice: undefined as object | undefined,
  setChoice: vi.fn(),
}));
vi.mock('@colanode/ui/contexts/app', () => ({ useApp: () => state.app }));
vi.mock('@colanode/ui/contexts/server', () => ({
  useServer: () => state.server,
}));
vi.mock('@colanode/ui/hooks/use-metadata', () => ({
  useMetadata: () => [state.choice, state.setChoice],
}));
vi.mock('@colanode/ui/components/layouts/containers/container', () => ({
  Container: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

const unset: ServerBrowserStorage = {
  text: { default: null, max: null },
  files: { default: null, max: null, keep: true, days: null },
  version: 0,
};
const workspace = {
  userId: 'one',
  name: 'Team',
  email: 'one@example.com',
  server: 'one.example.com',
  text: { bytes: 3 * MB, pages: 12 },
  files: { bytes: 5 * MB, files: 1 },
  otherBytes: MB,
  freeBytes: MB,
};
let usage: BrowserStorageUsage;
const executeQuery = vi.fn(async () => usage);
const executeMutation = vi.fn();

beforeEach(() => {
  usage = { workspaces: [workspace], clearing: false, lastClear: null };
  state.app.type = 'web';
  state.server.attributes = { browserStorage: unset, scopedDocumentSync: true };
  state.choice = undefined;
  state.setChoice.mockReset();
  executeMutation.mockReset();
  Object.assign(window, { colanode: { executeQuery, executeMutation } });
});

const open = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <BrowserStorageContainer />
    </QueryClientProvider>
  );
const optionsOf = (name: string) =>
  [...screen.getByRole<HTMLSelectElement>('combobox', { name }).options].map(
    ({ text }) => text
  );

it('shows what is measured, and offers amounts up to the maximum', async () => {
  state.server.attributes.browserStorage = {
    ...unset,
    text: { default: null, max: 64 * MB },
  };
  open();
  expect(
    await screen.findByText(/In use now: 10 MB in 1 workspace/)
  ).toBeInTheDocument();
  expect(screen.getByText('12 pages')).toBeInTheDocument();
  expect(screen.getByText('1 file')).toBeInTheDocument();
  expect(optionsOf('Page text')).toEqual([
    'Server default (32 MB, up to 128 pages)',
    '16 MB',
    '32 MB',
    '64 MB',
  ]);
  fireEvent.change(screen.getByRole('combobox', { name: 'Page text' }), {
    target: { value: String(64 * MB) },
  });
  expect(state.setChoice).toHaveBeenLastCalledWith({ textBytes: 64 * MB });
  fireEvent.change(screen.getByRole('combobox', { name: 'Attachments' }), {
    target: { value: '0' },
  });
  expect(state.setChoice).toHaveBeenLastCalledWith({ fileBytes: 0 });
});

it('says when a lowered maximum replaces the choice', async () => {
  state.server.attributes.browserStorage = {
    ...unset,
    text: { default: null, max: 64 * MB },
  };
  state.choice = { textBytes: 512 * MB };
  open();
  expect(screen.getByRole('combobox', { name: 'Page text' })).toHaveValue(
    String(64 * MB)
  );
  expect(
    screen.getByText(/You chose 512 MB, and this server now allows 64 MB/)
  ).toBeInTheDocument();
  await screen.findByText(/In use now/);
});

it('offers no amount where it would have no effect', async () => {
  state.server.attributes = { scopedDocumentSync: true };
  const { unmount } = open();
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(
    screen.getByText(/does not support choosing an amount yet/)
  ).toBeInTheDocument();
  await screen.findByText(/In use now/);
  unmount();

  state.server.attributes = {
    browserStorage: { ...unset, files: { ...unset.files, keep: false } },
    scopedDocumentSync: false,
  };
  open();
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(
    screen.getByText(/The text of every page you can open is stored/)
  ).toBeInTheDocument();
  expect(
    screen.getByText(/is set not to keep attachments in browsers/)
  ).toBeInTheDocument();
  await screen.findByText(/In use now/);
});

it('asks before removing, then says what was freed and what had to stay', async () => {
  executeMutation.mockImplementation(async () => {
    usage = {
      workspaces: [workspace],
      clearing: false,
      lastClear: {
        freedBytes: 7 * MB,
        unsentPages: 2,
        openPages: 1,
        unsentFiles: 1,
        openFiles: 0,
        failedWorkspaces: 0,
      },
    };
    return { success: true, output: {} };
  });
  open();
  await screen.findByText(/In use now/);
  fireEvent.click(screen.getByRole('button', { name: 'Remove kept data' }));
  expect(executeMutation).not.toHaveBeenCalled();
  expect(screen.getByRole('alertdialog')).toHaveTextContent(
    'cannot be opened offline until then. This includes pages you chose to keep offline.'
  );
  fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
  expect(await screen.findByText(/Removed 7 MB/)).toBeInTheDocument();
  expect(
    screen.getByText(
      'Kept 2 pages and 1 attachment with changes that have not reached the server.'
    )
  ).toBeInTheDocument();
  expect(
    screen.getByText('Kept 1 page in use, here or in another tab.')
  ).toBeInTheDocument();
  expect(executeMutation).toHaveBeenCalledExactlyOnceWith({
    type: 'browser.storage.clear',
  });
});

it('lets the operator set the amounts, but not a default above the maximum', async () => {
  executeMutation.mockImplementation(async ({ policy }) => ({
    success: true,
    output: { ...policy, version: 1 },
  }));
  render(<ServerBrowserStorageSettings accountId="operator" />);
  const [textDefault, textMax] = screen.getAllByRole('combobox');
  const save = screen.getByRole('button', { name: 'Save' });
  expect(save).toBeDisabled();
  fireEvent.change(textDefault!, { target: { value: String(128 * MB) } });
  fireEvent.change(textMax!, { target: { value: String(64 * MB) } });
  expect(save).toBeDisabled();
  expect(screen.getByRole('alert')).toHaveTextContent(
    'larger than its maximum'
  );
  fireEvent.change(textMax!, { target: { value: String(256 * MB) } });
  fireEvent.click(
    screen.getByRole('checkbox', { name: /Keep attachments in browsers/ })
  );
  fireEvent.click(save);
  await waitFor(() =>
    expect(screen.getByRole('status')).toHaveTextContent('Saved')
  );
  expect(executeMutation).toHaveBeenCalledExactlyOnceWith({
    type: 'server.browser-storage.change',
    accountId: 'operator',
    policy: {
      text: { default: 128 * MB, max: 256 * MB },
      files: { ...unset.files, keep: false },
    },
    expectedVersion: 0,
  });
});
