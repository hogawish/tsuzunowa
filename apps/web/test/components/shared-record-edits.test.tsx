import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import type { LocalNode } from '@colanode/client/types';
import { SharedRecordDialog } from '@colanode/ui/components/databases/shared-record-dialog';
import { RecordName } from '@colanode/ui/components/records/record-name';
import {
  createSharedRows,
  type SharedRows,
} from '@colanode/ui/lib/shared-rows';

const state = vi.hoisted(() => ({
  rows: null as unknown as SharedRows,
  reload: () => {},
  databaseLocked: false,
}));
vi.mock('@colanode/ui/contexts/database', () => ({
  useDatabase: () => ({
    id: 'database',
    shared: true,
    isLocked: state.databaseLocked,
    fields: [],
    partialShare: {
      rootId: 'space',
      canEdit: true,
      reload: state.reload,
      saved: state.rows.saved,
      stored: state.rows.stored,
    },
  }),
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({
    userId: 'guest',
    collections: { nodes: state.rows.nodes },
  }),
}));
// A test cannot type as a person does.
vi.mock('@colanode/ui/lib/own-input', () => ({
  focusUnasked: () => {},
  isOwnInput: () => true,
}));
vi.mock('@colanode/ui/components/records/record-attributes', () => ({
  RecordAttributes: () => <RecordName />,
}));
vi.mock('@colanode/ui/components/pages/shared-page-document', () => ({
  SharedPageDocument: () => null,
}));

type Patch = { action: string; name?: string; expectedRevision?: string };
const saves: { patch: Patch; answer: (output: object | Error) => void }[] = [];

beforeEach(() => {
  saves.length = 0;
  state.databaseLocked = false;
  state.rows = createSharedRows([
    {
      id: 'row',
      type: 'record',
      parentId: 'database',
      databaseId: 'database',
      name: 'Row',
      fields: {},
      localRevision: '0',
      serverRevision: '5',
    } as unknown as LocalNode,
  ]);
  const executeMutation = (patch: Patch) =>
    patch.action === 'read-shared-record'
      ? Promise.resolve({
          success: true,
          output: {
            action: 'read-shared-record',
            record: {
              content: null,
              revision: null,
              canEditBody: false,
              pages: [],
              files: [],
            },
          },
        })
      : new Promise((resolve, reject) => {
          saves.push({
            patch,
            answer: (output) =>
              output instanceof Error
                ? reject(output)
                : resolve({ success: true, output }),
          });
        });
  Object.assign(window, { colanode: { executeMutation } });
});

const open = async () => {
  render(
    <SharedRecordDialog recordId="row" initialOpen>
      Row
    </SharedRecordDialog>
  );
  return screen.findByDisplayValue<HTMLInputElement>('Row');
};
const type = (box: HTMLInputElement, value: string) =>
  fireEvent.change(box, { target: { value } });
const answer = (at: number, output: object | Error) =>
  act(async () => saves[at]!.answer(output));

it('keeps what was typed while a save was on its way and is refused', async () => {
  const box = await open();
  type(box, 'Row mine');
  await waitFor(() => expect(saves).toHaveLength(1), { timeout: 3000 });
  type(box, 'Row mine and more');
  await answer(0, {
    action: 'edit-shared-record-conflict',
    current: { revision: '9', name: 'Theirs', fields: {} },
  });
  expect(await screen.findByText('Title: Theirs')).toBeInTheDocument();
  expect(box).toHaveValue('Row mine and more');
  type(box, 'Row mine and more still');

  fireEvent.click(screen.getByRole('button', { name: 'Save my changes' }));
  await waitFor(() => expect(saves).toHaveLength(2));
  expect(saves[1]!.patch).toMatchObject({
    name: 'Row mine and more still',
    expectedRevision: '9',
  });
  await answer(1, { action: 'edit-shared-record', revision: '10' });
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(box).toHaveValue('Row mine and more still');
  expect(state.rows.stored('row')).toMatchObject({ serverRevision: '10' });
});

it('keeps it as well when the server cannot be reached', async () => {
  const box = await open();
  type(box, 'Row mine');
  await waitFor(() => expect(saves).toHaveLength(1), { timeout: 3000 });
  await answer(0, new Error('No connection'));
  expect(await screen.findByRole('alert')).toHaveTextContent('No connection');
  expect(box).toHaveValue('Row mine');

  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  fireEvent.keyDown(box, { key: 'Escape' });
  expect(confirm).toHaveBeenCalledOnce();
  expect(box).toBeInTheDocument();
  confirm.mockRestore();

  fireEvent.click(screen.getByRole('button', { name: 'Use saved values' }));
  await waitFor(() => expect(box).toHaveValue('Row'));
});

it('offers a page below a row only while the row is not locked', async () => {
  const box = await open();
  expect(screen.getByRole('button', { name: 'Add page' })).toBeEnabled();
  const row = state.rows.stored('row')!;
  act(() =>
    state.rows.receive([
      { ...row, locked: true, serverRevision: '6' } as LocalNode,
    ])
  );
  expect(screen.queryByRole('button', { name: 'Add page' })).toBeNull();
  expect(box).toHaveAttribute('readonly');
  act(() =>
    state.rows.receive([
      { ...row, locked: false, serverRevision: '7' } as LocalNode,
    ])
  );
  expect(screen.getByRole('button', { name: 'Add page' })).toBeEnabled();
});

it('does not offer to save into a database that was locked meanwhile', async () => {
  const box = await open();
  type(box, 'Row mine');
  await waitFor(() => expect(saves).toHaveLength(1), { timeout: 3000 });
  state.databaseLocked = true;
  await answer(0, new Error('This row is view only.'));
  expect(await screen.findByRole('alert')).toBeInTheDocument();
  expect(
    screen.getByRole('button', { name: 'Use saved values' })
  ).toBeEnabled();
  expect(screen.queryByRole('button', { name: 'Save my changes' })).toBeNull();
  // What was typed can still be copied.
  expect(box).toHaveValue('Row mine');
});
