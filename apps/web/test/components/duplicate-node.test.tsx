import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { LocalPageNode, LocalRecordNode } from '@colanode/client/types';
import { TableViewRow } from '@colanode/ui/components/databases/tables/table-view-row';
import { PageSettings } from '@colanode/ui/components/pages/page-settings';
import { RecordSettings } from '@colanode/ui/components/records/record-settings';

const state = vi.hoisted(() => ({
  execute: vi.fn(),
  navigate: vi.fn(),
  updateView: vi.fn(),
  router: { pathname: '/here', nodeId: 'host' as string | undefined },
  canCreateRecord: true,
  recordIds: undefined as string[] | undefined,
  toast: {
    loading: vi.fn(() => 'toast'),
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
  },
}));
vi.mock('@colanode/ui/hooks/use-kept-values', () => ({
  useKeptValues: () => [],
}));
vi.mock('sonner', () => ({ toast: state.toast }));
vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<object>()),
  useRouter: () => ({
    navigate: state.navigate,
    get state() {
      return {
        location: { pathname: state.router.pathname },
        matches: [{ params: { nodeId: state.router.nodeId } }],
      };
    },
  }),
}));
vi.mock('@colanode/ui/contexts/app', () => ({
  useApp: () => ({ type: 'web' }),
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({
    userId: 'human',
    collections: { nodes: { update: state.updateView } },
  }),
}));
vi.mock('@colanode/ui/contexts/database', () => ({
  useDatabase: () => ({
    id: 'db',
    role: 'editor',
    fields: [],
    canEdit: true,
    canCreateRecord: state.canCreateRecord,
  }),
}));
vi.mock('@colanode/ui/contexts/database-view', () => ({
  useDatabaseView: () => ({
    id: 'view',
    fields: [],
    nameWidth: 300,
    recordIds: state.recordIds,
  }),
}));
vi.mock(
  '@colanode/ui/components/databases/tables/table-view-name-cell',
  () => ({
    TableViewNameCell: ({ record }: { record: LocalRecordNode }) => (
      <span>{record.name}</span>
    ),
  })
);
vi.mock('@colanode/ui/components/pages/page-export', () => ({
  PageExportMenuItem: () => null,
}));
vi.mock(
  '@colanode/ui/components/collaborators/node-collaborator-audit',
  () => ({ NodeCollaboratorAudit: () => null })
);

const page = {
  id: 'page',
  type: 'page',
  name: 'Shot list',
  createdBy: 'human',
  createdAt: '2026-01-02T03:04:05.000Z',
} as LocalPageNode;
const record = {
  ...page,
  id: 'record',
  type: 'record',
  name: 'Shot 010',
  databaseId: 'db',
  fields: {},
} as unknown as LocalRecordNode;

const done = (values: object = {}) => ({
  success: true,
  output: {
    status: 'done',
    nodeId: 'copy',
    missingFiles: [],
    copiedChildren: 0,
    skippedChildren: 0,
    childrenUnknown: false,
    skippedFields: [],
    sharesDatabases: false,
    databasesInSource: false,
    ...values,
  },
});

const openMenu = async (name: string) => {
  await userEvent.click(screen.getByRole('button', { name }));
  return screen.findByRole('menuitem', { name: 'Duplicate' });
};
const choosePage = async () => {
  const view = render(<PageSettings page={page} role="editor" />);
  await userEvent.click(await openMenu('Page settings'));
  return view;
};

beforeEach(() => {
  vi.clearAllMocks();
  state.execute.mockReset().mockResolvedValue(done());
  state.router = { pathname: '/here', nodeId: 'host' };
  state.canCreateRecord = true;
  state.recordIds = undefined;
  Object.assign(window, { colanode: { executeMutation: state.execute } });
});

describe('Duplicate in the page menu', () => {
  it('copies the page and opens the copy', async () => {
    await choosePage();
    await waitFor(() =>
      expect(state.navigate).toHaveBeenCalledWith({
        to: '/workspace/$userId/$nodeId',
        params: { userId: 'human', nodeId: 'copy' },
      })
    );
    expect(state.execute).toHaveBeenCalledExactlyOnceWith({
      type: 'node.duplicate',
      userId: 'human',
      nodeId: 'page',
      duplicateId: expect.stringMatching(/pg$/),
    });
    expect(state.toast.success).toHaveBeenCalledOnce();
  });

  it('says what was not copied', async () => {
    state.execute.mockResolvedValue(
      done({
        missingFiles: ['a.png', 'b.png', 'c.png', 'd.png'],
        skippedChildren: 2,
        sharesDatabases: true,
        databasesInSource: true,
      })
    );
    await choosePage();
    await waitFor(() => expect(state.toast.warning).toHaveBeenCalledOnce());
    expect(state.toast.warning.mock.calls[0]).toEqual([
      'Duplicated',
      expect.objectContaining({
        description:
          'Attachments not copied: a.png, b.png, c.png and 1 more. ' +
          '2 subpages were not copied. ' +
          'Databases in the copy show the same rows as the original. ' +
          'Deleting the original also deletes the databases in it.',
      }),
    ]);
  });

  it('asks again with the same id while a long copy runs, and only once per page', async () => {
    let answer = (_: unknown) => {};
    state.execute
      .mockResolvedValueOnce({ success: true, output: { status: 'running' } })
      .mockImplementationOnce(
        () => new Promise((resolve) => (answer = resolve))
      );
    await choosePage();
    await waitFor(() => expect(state.execute).toHaveBeenCalledTimes(2));
    const [first, second] = state.execute.mock.calls;
    expect(second![0].duplicateId).toBe(first![0].duplicateId);

    // Choosing it a second time meanwhile does nothing.
    await userEvent.click(await openMenu('Page settings'));
    expect(state.execute).toHaveBeenCalledTimes(2);
    expect(state.toast.loading).toHaveBeenCalledOnce();

    answer(done());
    await waitFor(() => expect(state.navigate).toHaveBeenCalledOnce());
  });

  it('does not pull away someone who went on to another page', async () => {
    let answer = (_: unknown) => {};
    state.execute.mockImplementationOnce(
      () => new Promise((resolve) => (answer = resolve))
    );
    await choosePage();
    state.router.pathname = '/elsewhere';
    answer(done());
    await waitFor(() => expect(state.toast.success).toHaveBeenCalledOnce());
    expect(state.navigate).not.toHaveBeenCalled();
    const [, options] = state.toast.success.mock.calls[0] as unknown as [
      string,
      { action: { onClick: () => void } },
    ];
    options.action.onClick();
    expect(state.navigate).toHaveBeenCalledOnce();
  });

  it('shows why it failed and can be tried again', async () => {
    state.execute.mockResolvedValueOnce({
      success: false,
      error: { code: 'unknown', message: 'No connection.' },
    });
    await choosePage();
    await waitFor(() =>
      expect(state.toast.error).toHaveBeenCalledWith(
        'Could not duplicate',
        expect.objectContaining({ description: 'No connection.' })
      )
    );
    expect(state.navigate).not.toHaveBeenCalled();
    await userEvent.click(await openMenu('Page settings'));
    await waitFor(() => expect(state.navigate).toHaveBeenCalledOnce());
  });

  it.each([
    ['a viewer', page, 'viewer'],
    ['a collaborator', page, 'collaborator'],
    ['a published copy', { ...page, publicationId: 'review' }, 'admin'],
  ] as const)('is disabled for %s', async (_, node, role) => {
    render(<PageSettings page={node as LocalPageNode} role={role} />);
    expect(await openMenu('Page settings')).toHaveAttribute('data-disabled');
  });
});

describe('Duplicate in the record menu', () => {
  it.each([
    ['over the page it was opened from', 'host', 'modal/$modalNodeId'],
    ['on its own', 'record', '$nodeId'],
  ])('opens the copy %s', async (_, host, route) => {
    state.router.nodeId = host;
    render(<RecordSettings record={record} role="editor" />);
    await userEvent.click(await openMenu('Record settings'));
    await waitFor(() => expect(state.navigate).toHaveBeenCalledOnce());
    expect(state.navigate.mock.calls[0]![0].to).toMatch(
      new RegExp(`${route.replaceAll('$', '\\$')}$`)
    );
    expect(state.execute.mock.calls[0]![0].duplicateId).toMatch(/rc$/);
  });

  it('is disabled for someone who cannot add records', async () => {
    render(<RecordSettings record={record} role="collaborator" />);
    expect(await openMenu('Record settings')).toHaveAttribute('data-disabled');
  });
});

describe('Duplicate in the row menu', () => {
  const openRowMenu = async () => {
    render(<TableViewRow record={record} index={0} />);
    fireEvent.contextMenu(screen.getByText('Shot 010'));
    return screen.findByRole('menuitem', { name: 'Duplicate this row' });
  };

  it('adds the new row to a view that shows chosen rows', async () => {
    state.recordIds = ['record'];
    const draft = { type: 'database_view', recordIds: ['record'] };
    state.updateView.mockImplementation((_id, _options, change) => {
      change(draft);
      return { isPersisted: { promise: Promise.resolve() } };
    });
    await userEvent.click(await openRowMenu());
    await waitFor(() => expect(state.toast.success).toHaveBeenCalledOnce());
    expect(draft.recordIds).toEqual(['record', 'copy']);
  });

  it('stays in the table and offers to open the copy', async () => {
    await userEvent.click(await openRowMenu());
    await waitFor(() => expect(state.toast.success).toHaveBeenCalledOnce());
    expect(state.navigate).not.toHaveBeenCalled();
    const [, options] = state.toast.success.mock.calls[0] as unknown as [
      string,
      { action: { onClick: () => void } },
    ];
    options.action.onClick();
    expect(state.navigate).toHaveBeenCalledOnce();
  });

  it('is disabled for someone who cannot add records', async () => {
    state.canCreateRecord = false;
    expect(await openRowMenu()).toHaveAttribute('data-disabled');
  });
});
