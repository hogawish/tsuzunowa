import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { LocalRecordNode } from '@colanode/client/types';
import { TableBulkActions } from '@colanode/ui/components/databases/tables/table-bulk-actions';

const state = vi.hoisted(() => ({
  role: 'admin',
  execute: vi.fn(),
  clear: vi.fn(),
  days: undefined as number | undefined,
  success: vi.fn(),
  loading: vi.fn((..._args: unknown[]) => 'notice'),
  warning: vi.fn(),
  error: vi.fn(),
}));
vi.mock('@colanode/ui/contexts/server', () => ({
  useServer: () => ({ attributes: { trashDays: state.days } }),
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({ userId: 'human' }),
}));
vi.mock('@colanode/ui/contexts/database', () => ({
  useDatabase: () => ({
    id: 'db',
    role: state.role,
    fields: [
      {
        id: 'status',
        type: 'select',
        name: 'Status',
        index: 'a0',
        options: {
          done: { id: 'done', name: 'Done', color: 'blue', index: 'a0' },
        },
      },
      {
        id: 'tags',
        type: 'multi_select',
        name: 'Tags',
        index: 'a1',
        options: {
          red: { id: 'red', name: 'Red', color: 'red', index: 'a0' },
          blue: { id: 'blue', name: 'Blue', color: 'blue', index: 'a1' },
        },
      },
    ],
  }),
}));
vi.mock('sonner', () => ({
  toast: {
    success: state.success,
    error: state.error,
    warning: state.warning,
    loading: state.loading,
    dismiss: vi.fn(),
  },
}));
const records = ['Alpha', 'Beta'].map((name, index) => ({
  id: `${index}`,
  type: 'record',
  name,
  createdBy: 'other',
  databaseId: 'db',
  fields: {},
})) as LocalRecordNode[];
beforeEach(() => {
  state.role = 'admin';
  state.execute
    .mockReset()
    .mockResolvedValue({ success: true, output: { waitFor: 0, failures: [] } });
  for (const notice of [state.loading, state.warning, state.error])
    notice.mockClear();
  state.clear.mockReset();
  state.success.mockReset();
  state.days = undefined;
  Object.assign(window, { colanode: { executeMutation: state.execute } });
});
describe('table selected-row actions', () => {
  it('shows the target rows, then sends only the chosen field for all of them at once', async () => {
    render(<TableBulkActions records={records} clearSelection={state.clear} />);
    fireEvent.click(screen.getByText('Edit selected'));
    expect(screen.getByLabelText('Rows to change')).toHaveTextContent(
      'AlphaBeta'
    );
    fireEvent.change(screen.getByLabelText('Field to edit'), {
      target: { value: 'status' },
    });
    fireEvent.change(screen.getByLabelText('New value'), {
      target: { value: 'done' },
    });
    fireEvent.click(screen.getByText('Apply to 2 rows'));
    // The dialog does not wait for the rows.
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() =>
      expect(state.clear).toHaveBeenCalledWith(new Set(['0', '1']))
    );
    expect(state.execute.mock.calls.map(([input]) => input)).toEqual([
      {
        type: 'record.fields.set',
        userId: 'human',
        databaseId: 'db',
        recordIds: ['0', '1'],
        fieldId: 'status',
        change: { action: 'set', value: { type: 'string', value: 'done' } },
      },
    ]);
    expect(state.success.mock.calls[0]![0]).toBe('Updated 2 rows');
  });
  it('adds or removes options, and asks for at least one', async () => {
    render(<TableBulkActions records={records} clearSelection={state.clear} />);
    fireEvent.click(screen.getByText('Edit selected'));
    fireEvent.change(screen.getByLabelText('Field to edit'), {
      target: { value: 'tags' },
    });
    fireEvent.click(screen.getByLabelText('Add'));
    fireEvent.click(screen.getByText('Apply to 2 rows'));
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Choose at least one option.'
    );
    expect(state.execute).not.toHaveBeenCalled();

    const list = screen.getByLabelText<HTMLSelectElement>('New value');
    for (const option of list.options)
      option.selected = option.value === 'blue';
    fireEvent.change(list);
    fireEvent.click(screen.getByText('Apply to 2 rows'));
    await waitFor(() => expect(state.execute).toHaveBeenCalledOnce());
    expect(state.execute.mock.calls[0]![0].change).toEqual({
      action: 'add',
      optionIds: ['blue'],
    });
    await waitFor(() => expect(state.clear).toHaveBeenCalled());
  });
  it('asks for a hundred rows at a time, waits when told to, and names what failed', async () => {
    const many = Array.from({ length: 250 }, (_, index) => ({
      ...records[0]!,
      id: `${index}`,
      name: `Row ${index}`,
    }));
    let isRefused = false;
    state.execute.mockImplementation(async ({ recordIds }) => {
      if (recordIds[0] === '100' && !isRefused) {
        isRefused = true;
        return { success: true, output: { waitFor: 10, failures: [] } };
      }
      return {
        success: true,
        output: {
          waitFor: 0,
          failures: recordIds.includes('120')
            ? [{ id: '120', reason: 'You are not allowed to edit it.' }]
            : [],
        },
      };
    });
    render(<TableBulkActions records={many} clearSelection={state.clear} />);
    fireEvent.click(screen.getByText('Edit selected'));
    fireEvent.change(screen.getByLabelText('Field to edit'), {
      target: { value: 'status' },
    });
    fireEvent.change(screen.getByLabelText('New value'), {
      target: { value: 'done' },
    });
    fireEvent.click(screen.getByText('Apply to 250 rows'));
    expect(screen.getByRole('toolbar')).toHaveTextContent('Updating…');
    expect(state.loading.mock.calls[0]![0]).toBe('Updating 0 of 250 rows…');
    await waitFor(() => expect(state.warning).toHaveBeenCalledOnce());
    expect(
      state.execute.mock.calls.map(([input]) => input.recordIds.length)
    ).toEqual([100, 100, 100, 50]);
    const [title, options] = state.warning.mock.calls[0]!;
    expect(title).toBe('Updated 249 of 250 rows');
    const notice = render(options.description);
    expect(notice.container).toHaveTextContent(
      'You are not allowed to edit it. (1)Row 120'
    );
    // The one that failed stays selected.
    const [completed] = state.clear.mock.calls[0]!;
    expect(completed.size).toBe(249);
    expect(completed.has('120')).toBe(false);
  });
  it('does not delete before confirmation and retains failures for a partial delete', async () => {
    state.execute
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({
        success: false,
        error: { message: 'Permission changed' },
      });
    render(<TableBulkActions records={records} clearSelection={state.clear} />);
    fireEvent.click(screen.getByText('Delete selected'));
    expect(state.execute).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Delete 2 rows'));
    await waitFor(() => expect(state.warning).toHaveBeenCalledOnce());
    const [title, options] = state.warning.mock.calls[0]!;
    expect(title).toBe('Deleted 1 of 2 rows');
    expect(render(options.description).container).toHaveTextContent(
      'Permission changed (1)Beta'
    );
    expect(state.clear).toHaveBeenCalledWith(new Set(['0']));
    expect(state.execute.mock.calls[0]![0]).toEqual({
      type: 'node.delete',
      userId: 'human',
      nodeId: '0',
    });
  });
  it('deletes at once what can be restored, and takes it back together', async () => {
    state.days = 30;
    const { rerender } = render(
      <TableBulkActions records={records} clearSelection={state.clear} />
    );
    // From the menu of a row, and only once however often this is drawn.
    const request = { action: 'delete' as const, serial: 1 };
    for (let i = 0; i < 2; i++)
      rerender(
        <TableBulkActions
          records={records}
          clearSelection={state.clear}
          request={request}
        />
      );
    await waitFor(() => expect(state.success).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(state.execute).toHaveBeenCalledTimes(2);
    const [message, { action }] = state.success.mock.calls[0]!;
    expect(message).toBe('Deleted 2 rows');

    state.execute.mockClear();
    // One of them was not sent yet, and the server has deleted the other.
    state.execute.mockImplementation(async ({ action, nodeId, nodeIds }) => ({
      success: true,
      output: {
        action,
        result:
          action === 'undo'
            ? nodeId === '0'
            : nodeIds.map((nodeId: string) => ({
                nodeId,
                status: 'restored',
                movedTo: null,
                message: null,
              })),
      },
    }));
    action.onClick();
    await waitFor(() => expect(state.execute).toHaveBeenCalledTimes(3));
    expect(
      state.execute.mock.calls.map(([{ action, nodeId, nodeIds }]) => [
        action,
        nodeId ?? nodeIds,
      ])
    ).toEqual([
      ['undo', '0'],
      ['undo', '1'],
      ['restore', ['1']],
    ]);
  });
  it('respects read-only records instead of enabling bulk writes', () => {
    state.role = 'viewer';
    render(<TableBulkActions records={records} clearSelection={state.clear} />);
    expect(screen.getByText('Edit selected')).toBeDisabled();
    expect(screen.getByText('Delete selected')).toBeDisabled();
    expect(state.execute).not.toHaveBeenCalled();
  });
});

it('skips only locked rows and reports their count', async () => {
  render(
    <TableBulkActions
      records={[records[0]!, { ...records[1]!, locked: true }]}
      clearSelection={state.clear}
    />
  );
  fireEvent.click(screen.getByText('Edit selected'));
  fireEvent.change(screen.getByLabelText('Field to edit'), {
    target: { value: 'status' },
  });
  fireEvent.change(screen.getByLabelText('New value'), {
    target: { value: 'done' },
  });
  fireEvent.click(screen.getByText('Apply to 2 rows'));
  await waitFor(() => expect(state.execute).toHaveBeenCalledOnce());
  expect(state.execute.mock.calls[0]![0].recordIds).toEqual(['0']);
  expect(JSON.stringify(state.success.mock.calls)).toContain(
    'Skipped 1 row (locked).'
  );
});
