import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { SidebarSharedPages } from '@colanode/ui/components/layouts/sidebars/sidebar-shared-pages';
import { SharedDatabasePage } from '@colanode/ui/components/pages/shared-database';
import { SharedPageView } from '@colanode/ui/components/pages/shared-page';

vi.mock(import('@tanstack/react-router'), async (original) => ({
  ...(await original()),
  Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a>,
}));
const list = vi.hoisted(() => ({
  query: {} as Record<string, unknown>,
  hasDraft: false,
}));
vi.mock('@colanode/ui/hooks/use-query', () => ({ useQuery: () => list.query }));
vi.mock('@colanode/ui/hooks/use-follow-block-link', () => ({
  useFollowBlockLink: () => undefined,
}));
vi.mock('@colanode/ui/hooks/use-reading-position', () => ({
  useReadingPosition: () => ({ scrollId: 'page' }),
}));
vi.mock('@colanode/ui/contexts/workspace', async () => {
  const { createContext } = await import('react');
  return {
    WorkspaceContext: createContext(null),
    useWorkspace: () => ({
      userId: 'guest',
      workspaceId: 'workspace',
      collections: {},
    }),
  };
});
vi.mock('@colanode/ui/components/databases/database', () => ({
  Database: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@colanode/ui/components/databases/database-views', () => ({
  DatabaseViews: () => <input aria-label="Draft" />,
}));
vi.mock('@colanode/ui/components/trash/deleted-notice', () => ({
  DeletedNotice: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@colanode/ui/components/pages/page-export', () => ({
  PageExport: ({ children }: { children: React.ReactNode }) => children,
  PageExportProvider: ({ children }: { children: React.ReactNode }) => children,
  PageExportSettings: () => null,
}));
vi.mock('@colanode/ui/components/pages/shared-page-document', async () => {
  const { useContext } = await import('react');
  const { SharedDraftsContext } =
    await import('@colanode/ui/contexts/shared-drafts');
  return {
    SharedPageDocument: () => {
      const hold = useContext(SharedDraftsContext);
      useEffect(() => hold?.(() => list.hasDraft), [hold]);
      return <p>Body</p>;
    },
  };
});

const noAnswer = { success: false, error: { code: 'api_error', message: '' } };
const refused = {
  success: false,
  error: { code: 'shared_item_unavailable', message: '' },
};
const table = {
  success: true,
  output: {
    action: 'read-database',
    database: {
      partialSync: true,
      editRootId: 'space',
      database: { id: 'table', name: 'Table', rootId: 'space', fields: {} },
      nodes: [],
    },
  },
};
const page = (name: string) => ({
  success: true,
  output: {
    action: 'read',
    page: {
      id: 'page',
      name,
      revision: '1',
      partialSync: true,
      pages: [{ id: 'child', name: 'Child' }],
    },
  },
});
const execute = vi.fn();
const pass = (ms = 15_000) =>
  act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

beforeEach(() => {
  vi.useFakeTimers();
  execute.mockReset();
  list.hasDraft = false;
  Object.assign(window, { colanode: { executeMutation: execute } });
});
afterEach(() => vi.useRealTimers());

it('keeps a shared table and its drafts until the server says no', async () => {
  execute.mockResolvedValue(table);
  render(<SharedDatabasePage pageId="page" databaseId="table" />);
  await pass(0);
  const draft = screen.getByLabelText('Draft');
  fireEvent.change(draft, { target: { value: 'typed' } });

  execute.mockResolvedValue(noAnswer);
  await pass();
  execute.mockRejectedValue(new Error('The worker is gone'));
  await pass();
  expect(execute).toHaveBeenCalledTimes(3);
  expect(screen.getByLabelText('Draft')).toBe(draft);

  // Asked again by itself, also after failures.
  execute.mockResolvedValue(table);
  await pass();
  expect(execute).toHaveBeenCalledTimes(4);
  expect(screen.getByLabelText('Draft')).toBe(draft);
  expect(draft).toHaveValue('typed');

  execute.mockResolvedValue(refused);
  await pass();
  expect(screen.getByRole('alert')).toHaveTextContent('unavailable');
  expect(screen.queryByLabelText('Draft')).toBeNull();
});

it('says so when a table could not be read at all', async () => {
  execute.mockResolvedValue(noAnswer);
  render(<SharedDatabasePage pageId="page" databaseId="table" />);
  await pass(0);
  expect(screen.getByRole('alert')).toHaveTextContent('unavailable');
});

it('keeps a shared page in the same way, and for a row that is open', async () => {
  execute.mockResolvedValue(page('First'));
  render(<SharedPageView pageId="page" />);
  await pass(0);
  expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('First');
  execute.mockResolvedValue(noAnswer);
  await pass();
  expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('First');

  list.hasDraft = true;
  execute.mockResolvedValue(page('Second'));
  await pass();
  expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('First');
  list.hasDraft = false;
  await pass();
  expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Second');

  execute.mockResolvedValue(refused);
  await pass();
  expect(screen.getByRole('alert')).toHaveTextContent('unavailable');
});

it('keeps what the shared list has', async () => {
  list.query = { data: [{ id: 'page', name: 'Parent' }], isError: true };
  execute.mockResolvedValue(page('Parent'));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SidebarSharedPages />
    </QueryClientProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: 'Expand Parent' }));
  await pass(10);
  expect(screen.getByText('Child')).toBeInTheDocument();
  execute.mockResolvedValue(noAnswer);
  await pass(15_100);
  expect(execute).toHaveBeenCalledTimes(2);
  expect(screen.getByText('Child')).toBeInTheDocument();
  execute.mockResolvedValue(refused);
  await pass(15_100);
  expect(screen.queryByText('Child')).toBeNull();
  expect(screen.getByText('Retry loading children')).toBeInTheDocument();
});

it('offers a page below a shared page only while it is not locked', async () => {
  const answer = (access: object) => {
    const read = page('First');
    Object.assign(read.output.page, { editRootId: 'space', ...access });
    return read;
  };
  execute.mockResolvedValue(answer({ canEdit: true }));
  render(<SharedPageView pageId="page" />);
  await pass(0);
  expect(screen.getByRole('button', { name: 'Add page' })).toBeEnabled();
  execute.mockResolvedValue(answer({ canEdit: false, locked: true }));
  await pass();
  expect(screen.getByText('Shared page · Locked')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Add page' })).toBeNull();
});
