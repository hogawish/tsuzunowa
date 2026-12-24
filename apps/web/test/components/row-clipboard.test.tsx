import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { LocalRecordNode } from '@colanode/client/types';
import { DatabaseContext } from '@colanode/ui/contexts/database';
import { DatabaseViewContext } from '@colanode/ui/contexts/database-view';
import { DatabaseViewsContext } from '@colanode/ui/contexts/database-views';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';
import { useRowClipboard } from '@colanode/ui/hooks/use-row-clipboard';

import { fireClipboard, TestClipboard } from '../helpers/clipboard';

const mocks = vi.hoisted(() => ({
  execute: vi.fn(),
  toast: {
    loading: vi.fn(() => 'toast'),
    success: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));
vi.mock('sonner', () => ({ toast: mocks.toast }));

const rows = [
  { id: 'onerc', name: 'Shot 010' },
  { id: 'tworc', name: 'Shot 020' },
] as LocalRecordNode[];

const Table = ({
  id,
  selected,
}: {
  id: string;
  selected: LocalRecordNode[];
}) => {
  const ref = useRef<HTMLDivElement>(null);
  useRowClipboard(ref, selected);
  return (
    <div ref={ref} data-testid={id}>
      <input type="checkbox" aria-label={`Select in ${id}`} />
      <input type="text" aria-label={`Cell in ${id}`} />
    </div>
  );
};

type Options = {
  selected?: LocalRecordNode[];
  userId?: string;
  canCreateRecord?: boolean;
  recordIds?: string[];
  inline?: boolean;
  update?: () => unknown;
};
const element = (id: string, options: Options = {}) => (
  <WorkspaceContext.Provider
    value={
      {
        userId: options.userId ?? 'human',
        workspaceId: 'examplewc',
        collections: { nodes: { update: options.update } },
      } as never
    }
  >
    <DatabaseContext.Provider
      value={{ id, canCreateRecord: options.canCreateRecord ?? true } as never}
    >
      <DatabaseViewsContext.Provider
        value={{ inline: options.inline ?? false } as never}
      >
        <DatabaseViewContext.Provider
          value={{ id: 'view', recordIds: options.recordIds } as never}
        >
          <Table id={id} selected={options.selected ?? []} />
        </DatabaseViewContext.Provider>
      </DatabaseViewsContext.Provider>
    </DatabaseContext.Provider>
  </WorkspaceContext.Provider>
);
const report = (nodeId: string, values = {}) => ({
  success: true,
  output: {
    status: 'done',
    nodeId,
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
const idle = () => new Promise((resolve) => setTimeout(resolve, 20));
const inputs = () => mocks.execute.mock.calls.map(([input]) => input);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.execute
    .mockReset()
    .mockImplementation(async (input) =>
      input.type === 'node.duplicate'
        ? report(input.duplicateId)
        : { success: true, output: {} }
    );
  Object.assign(window, { colanode: { executeMutation: mocks.execute } });
});
afterEach(() => {
  cleanup();
  document.body.replaceChildren();
});

it('copies every selected row into the same table, and can undo it', async () => {
  const view = render(element('shots', { selected: rows }));
  const checkbox = view.getByLabelText('Select in shots');
  fireEvent.pointerDown(checkbox);
  const clipboard = new TestClipboard();
  fireClipboard(checkbox, 'copy', clipboard);
  const url = `${window.location.origin}/examplewc/onerc`;
  expect(clipboard.getData('text/plain').split('\n')[0]).toBe(
    `Shot 010 ${url}`
  );
  expect(clipboard.getData('text/html')).toContain(
    `<a href="${url}">Shot 010</a>`
  );

  mocks.toast.success.mockClear();
  fireClipboard(document.body, 'paste', clipboard);
  await waitFor(() =>
    expect(mocks.toast.success).toHaveBeenCalledWith(
      'Duplicated 2 rows',
      expect.anything()
    )
  );
  expect(inputs()).toEqual(
    ['onerc', 'tworc'].map((nodeId) => ({
      type: 'node.duplicate',
      userId: 'human',
      nodeId,
      duplicateId: expect.stringMatching(/rc$/),
      parentId: 'shots',
    }))
  );

  const created = inputs().map((input) => input.duplicateId);
  mocks.toast.success.mock.calls.at(-1)![1].action.onClick();
  await waitFor(() =>
    expect(
      inputs()
        .filter((input) => input.type === 'node.delete')
        .map((input) => input.nodeId)
    ).toEqual(created)
  );
});

it('pastes into the table that was clicked last and names what did not fit', async () => {
  const update = vi.fn((_id: string, change: (draft: object) => void) => {
    const draft = { type: 'database_view', recordIds: ['old'] };
    change(draft);
    return { draft, isPersisted: { promise: Promise.resolve() } };
  });
  const view = render(
    <>
      {element('shots', { selected: [rows[0]!], inline: true })}
      {element('archive', { inline: true, recordIds: ['old'], update })}
    </>
  );
  const clipboard = new TestClipboard();
  fireEvent.pointerDown(view.getByTestId('shots'));
  fireClipboard(document.body, 'copy', clipboard);
  mocks.toast.success.mockClear();
  mocks.execute.mockImplementation(async (input) =>
    report(input.duplicateId, { skippedFields: ['Frames'] })
  );
  fireEvent.pointerDown(view.getByTestId('archive'));
  fireClipboard(document.body, 'paste', clipboard);
  await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledOnce());
  expect(inputs()).toHaveLength(1);
  expect(inputs()[0]).toMatchObject({ nodeId: 'onerc', parentId: 'archive' });
  expect(mocks.toast.success.mock.calls[0]![1].description).toBe(
    'Values with no matching column here: Frames.'
  );
  // A view of chosen rows takes the new one in.
  expect(update.mock.results[0]!.value.draft.recordIds).toEqual([
    'old',
    inputs()[0].duplicateId,
  ]);
});

it('leaves cells, fields and selected text alone', async () => {
  const view = render(element('shots', { selected: rows }));
  const cell = view.getByLabelText('Cell in shots');
  fireEvent.pointerDown(cell);
  const clipboard = new TestClipboard();
  expect(fireClipboard(cell, 'copy', clipboard).defaultPrevented).toBe(false);
  expect(clipboard.getData('text/plain')).toBe('');

  fireClipboard(document.body, 'copy', clipboard);
  expect(fireClipboard(cell, 'paste', clipboard).defaultPrevented).toBe(false);

  const text = new TestClipboard();
  text.setData('text/plain', 'just text');
  expect(fireClipboard(document.body, 'paste', text).defaultPrevented).toBe(
    false
  );
  await idle();
  expect(mocks.execute).not.toHaveBeenCalled();
});

it('does nothing for an embedded table nobody clicked', async () => {
  const view = render(element('shots', { selected: rows, inline: true }));
  const clipboard = new TestClipboard();
  fireEvent.pointerDown(view.getByTestId('shots'));
  fireClipboard(document.body, 'copy', clipboard);
  fireEvent.pointerDown(document.body);
  fireClipboard(document.body, 'paste', clipboard);
  await idle();
  expect(mocks.execute).not.toHaveBeenCalled();
});

it('refuses rows from another account, and places without permission', async () => {
  const view = render(element('shots', { selected: rows }));
  const clipboard = new TestClipboard();
  fireClipboard(document.body, 'copy', clipboard);
  view.unmount();

  const other = render(element('shots', { userId: 'someone' }));
  fireClipboard(document.body, 'paste', clipboard);
  other.unmount();
  render(element('shots', { canCreateRecord: false }));
  fireClipboard(document.body, 'paste', clipboard);
  await idle();
  expect(mocks.toast.error).toHaveBeenCalledTimes(2);
  expect(mocks.execute).not.toHaveBeenCalled();
});

it('refuses too many rows, and a second paste while one is running', async () => {
  let answer = () => {};
  mocks.execute.mockImplementation(
    (input) =>
      new Promise((resolve) => {
        answer = () => resolve(report(input.duplicateId));
      })
  );
  const many = Array.from({ length: 101 }, (_, index) => ({
    id: `r${index}`,
    name: `Row ${index}`,
  })) as LocalRecordNode[];
  const view = render(element('shots', { selected: many }));
  const clipboard = new TestClipboard();
  fireClipboard(document.body, 'copy', clipboard);
  fireClipboard(document.body, 'paste', clipboard);
  expect(mocks.toast.error).toHaveBeenCalledOnce();
  expect(mocks.execute).not.toHaveBeenCalled();

  view.rerender(element('shots', { selected: [rows[0]!] }));
  fireClipboard(document.body, 'copy', clipboard);
  fireClipboard(document.body, 'paste', clipboard);
  fireClipboard(document.body, 'paste', clipboard);
  fireEvent.keyDown(document.body, { key: 'v', ctrlKey: true, repeat: true });
  fireClipboard(document.body, 'paste', clipboard);
  await idle();
  expect(mocks.execute).toHaveBeenCalledOnce();
  answer();
  await idle();
});

it('does not cut rows', () => {
  render(element('shots', { selected: rows }));
  const clipboard = new TestClipboard();
  fireClipboard(document.body, 'cut', clipboard);
  expect(clipboard.getData('text/plain')).toBe('');
  expect(mocks.toast.info).toHaveBeenCalledOnce();
});
