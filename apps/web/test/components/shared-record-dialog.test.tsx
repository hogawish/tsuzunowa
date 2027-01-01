import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { LocalNode } from '@colanode/client/types';
import {
  SharedRecordDialog,
  SharedRecordDialogHost,
} from '@colanode/ui/components/databases/shared-record-dialog';
import { createSharedRows } from '@colanode/ui/lib/shared-rows';

const state = vi.hoisted(() => ({
  nodes: null as unknown,
  record: {
    id: 'record',
    type: 'record',
    parentId: 'database',
    databaseId: 'database',
    name: 'Green card',
  },
}));
vi.mock('@colanode/ui/contexts/database', () => ({
  useDatabase: () => ({ id: 'database' }),
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({
    userId: 'guest',
    collections: { nodes: state.nodes },
  }),
}));
vi.mock('@colanode/ui/components/records/record-attributes', () => ({
  RecordAttributes: () => <p>Read only properties</p>,
}));
vi.mock('@colanode/ui/components/records/record-provider', () => ({
  RecordProvider: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@colanode/ui/components/pages/shared-page-document', () => ({
  SharedPageDocument: ({ content }: { content: unknown }) => (
    <p>{JSON.stringify(content)}</p>
  ),
}));

const setRows = () => {
  state.nodes = createSharedRows([
    { ...state.record } as unknown as LocalNode,
  ]).nodes;
};
beforeEach(setRows);

afterEach(() => {
  state.record.parentId = 'database';
  vi.unstubAllGlobals();
});

it('reads the selected shared record only when opened and shows its body', async () => {
  const executeMutation = vi.fn(async () => ({
    success: true,
    output: {
      action: 'read-export',
      snapshot: {
        kind: 'record',
        id: 'record',
        name: 'Green card',
        content: { type: 'rich_text', blocks: { body: { type: 'paragraph' } } },
        files: [{ id: 'image', name: 'green.png', subtype: 'image' }],
        children: [],
        nextOffset: null,
      },
    },
  }));
  Object.assign(window, { colanode: { executeMutation } });
  render(<SharedRecordDialog recordId="record">Open card</SharedRecordDialog>);
  expect(executeMutation).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Open card' }));
  expect(await screen.findByText(/paragraph/)).toBeInTheDocument();
  expect(screen.getByText('Read only properties')).toBeInTheDocument();
  expect(executeMutation).toHaveBeenCalledWith({
    type: 'page.share',
    action: 'read-export',
    userId: 'guest',
    pageId: 'record',
  });
});

it('does not show a response for another record or an unavailable export', async () => {
  const executeMutation = vi.fn(async () => ({
    success: true,
    output: {
      action: 'read-export',
      snapshot: { kind: 'record', id: 'other', content: null },
    },
  }));
  Object.assign(window, { colanode: { executeMutation } });
  render(<SharedRecordDialog recordId="record">Open card</SharedRecordDialog>);
  fireEvent.click(screen.getByRole('button', { name: 'Open card' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'This record is unavailable.'
  );
  expect(screen.queryByText('Read only properties')).toBeNull();
});

it('does not request a record outside the current shared database', async () => {
  state.record.parentId = 'another-database';
  setRows();
  const executeMutation = vi.fn();
  Object.assign(window, { colanode: { executeMutation } });
  render(<SharedRecordDialog recordId="record">Open card</SharedRecordDialog>);
  await waitFor(() => expect(executeMutation).not.toHaveBeenCalled());
  expect(screen.queryByRole('button', { name: 'Open card' })).toBeNull();
});

it('opens a deep-linked record only inside the authorized database snapshot', async () => {
  const executeMutation = vi.fn(async () => ({ success: false }));
  Object.assign(window, { colanode: { executeMutation } });
  const view = render(
    <SharedRecordDialog recordId="record" initialOpen>
      Linked record
    </SharedRecordDialog>
  );
  await waitFor(() => expect(executeMutation).toHaveBeenCalledTimes(1));
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'This record is unavailable.'
  );
  view.unmount();
  executeMutation.mockClear();
  state.record.parentId = 'another-database';
  setRows();
  render(
    <SharedRecordDialog recordId="record" initialOpen>
      Linked record
    </SharedRecordDialog>
  );
  expect(executeMutation).not.toHaveBeenCalled();
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('stays open when its row leaves the table, and returns the focus', async () => {
  const executeMutation = vi.fn(async () => ({ success: false }));
  Object.assign(window, { colanode: { executeMutation } });
  const table = (isRowShown: boolean) => (
    <SharedRecordDialogHost>
      {isRowShown && (
        <SharedRecordDialog recordId="record">Open card</SharedRecordDialog>
      )}
    </SharedRecordDialogHost>
  );
  const view = render(table(true));
  const button = screen.getByRole('button', { name: 'Open card' });
  button.focus();
  fireEvent.click(button);
  expect(await screen.findByRole('dialog')).toBeInTheDocument();
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await waitFor(() => expect(button).toHaveFocus());

  fireEvent.click(button);
  const dialog = await screen.findByRole('dialog');
  view.rerender(table(false));
  expect(screen.queryByText('Open card')).toBeNull();
  expect(screen.getByRole('dialog')).toBe(dialog);
});
