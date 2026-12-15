import { act, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import type { LocalNode } from '@colanode/client/types';
import { Document } from '@colanode/ui/components/documents/document';
import { AppContext } from '@colanode/ui/contexts/app';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

const query = vi.hoisted(() => ({
  connected: true,
  revision: '',
  pending: false,
  error: false,
  execute: vi.fn(),
}));
vi.mock('@colanode/ui/hooks/use-server-connection', () => ({
  useServerConnection: () => (query.connected ? 'connected' : 'disconnected'),
}));
vi.mock('@colanode/ui/hooks/use-live-query', () => ({
  useLiveQuery: ({ type }: { type: string }) => ({
    data:
      type === 'document.state.get'
        ? query.revision
          ? { revision: query.revision }
          : null
        : type === 'document.outbox.get'
          ? query.pending
          : [],
    isError: query.error,
    isPending: false,
  }),
}));
vi.mock('@colanode/ui/components/documents/document-editor', () => ({
  DocumentEditor: () => <div>Editor</div>,
}));
beforeEach(() => {
  Object.assign(query, {
    connected: true,
    revision: '',
    pending: false,
    error: false,
  });
  query.execute.mockReset().mockResolvedValue({ revision: null });
  vi.stubGlobal('colanode', { executeQuery: query.execute });
});
const view = (id = 'page', serverRevision = '2', hasDocument = false) => (
  <AppContext.Provider value={{ type: 'web' }}>
    <WorkspaceContext.Provider value={{ userId: 'user' } as never}>
      <Document
        node={{ id, type: 'page', serverRevision, hasDocument } as LocalNode}
        canEdit
      />
    </WorkspaceContext.Provider>
  </AppContext.Provider>
);
it('waits for explicit absence before opening an empty editor', async () => {
  render(view());
  expect(screen.queryByText('Editor')).toBeNull();
  expect(await screen.findByText('Editor')).toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('no saved body');
});
it('ignores a late reply after disconnect and checks again on reconnect', async () => {
  let resolve!: (value: unknown) => void;
  query.execute.mockReturnValueOnce(
    new Promise((r) => {
      resolve = r;
    })
  );
  const ui = render(view());
  query.connected = false;
  ui.rerender(view());
  await act(async () => resolve({ revision: null }));
  expect(screen.getByRole('status')).toHaveTextContent('Disconnected');
  expect(screen.queryByText('Editor')).toBeNull();
  query.connected = true;
  ui.rerender(view());
  expect(await screen.findByText('Editor')).toBeInTheDocument();
  expect(query.execute).toHaveBeenCalledTimes(2);
});
it('keeps cached pages and new drafts available offline', () => {
  query.connected = false;
  const ui = render(view('draft', '0'));
  expect(screen.getByText('Editor')).toBeInTheDocument();
  query.revision = '3';
  ui.rerender(view('cached'));
  expect(screen.getByText('Editor')).toBeInTheDocument();
  expect(query.execute).not.toHaveBeenCalled();
});
it('waits for remote content to reach the local store', async () => {
  query.execute.mockResolvedValue({ revision: '4' });
  const ui = render(view());
  expect(
    await screen.findByText(/server has a saved body/)
  ).toBeInTheDocument();
  expect(screen.queryByText('Editor')).toBeNull();
  query.revision = '4';
  ui.rerender(view());
  expect(screen.getByText('Editor')).toBeInTheDocument();
});
it('never uses an unverified response as evidence of emptiness', async () => {
  query.execute.mockRejectedValue(new Error('timeout'));
  render(view());
  expect(await screen.findByText(/Could not check/)).toBeInTheDocument();
  expect(screen.queryByText('Editor')).toBeNull();
});
it('does not reopen denied cached content on disconnect', async () => {
  query.revision = '5';
  query.execute.mockResolvedValue('denied');
  const ui = render(view());
  await screen.findByText(/no longer have access/);
  query.connected = false;
  ui.rerender(view());
  expect(screen.queryByText('Editor')).toBeNull();
});
it('does not mark pending or previously known documents empty', async () => {
  query.pending = true;
  const ui = render(view());
  await act(async () => {
    await query.execute.mock.results[0]?.value;
  });
  expect(screen.queryByText('Editor')).toBeNull();
  query.pending = false;
  ui.rerender(view('page', '2', true));
  expect(screen.queryByText('Editor')).toBeNull();
});
