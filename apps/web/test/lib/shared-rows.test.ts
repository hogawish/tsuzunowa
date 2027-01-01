import { createTransaction } from '@tanstack/react-db';
import { expect, it, vi } from 'vitest';

import type { LocalNode } from '@colanode/client/types';
import { applySharedRecordTransaction } from '@colanode/ui/lib/nodes';
import {
  createSharedRows,
  sharedRecordDraftFields,
} from '@colanode/ui/lib/shared-rows';

it('shows the retained draft without changing the latest stored values', () => {
  const stored = {
    note: { type: 'text' as const, value: 'Their edit' },
    number: { type: 'number' as const, value: 7 },
  };
  const draft = {
    note: { type: 'text' as const, value: 'My edit' },
    number: null,
  };
  expect(sharedRecordDraftFields(stored, draft)).toEqual({ note: draft.note });
  expect(stored.note.value).toBe('Their edit');
  expect(stored.number.value).toBe(7);
});

const row = (name: string, note: string, serverRevision: string) =>
  ({
    id: 'row',
    type: 'record',
    name,
    fields: { note: { type: 'text', value: note } },
    localRevision: '0',
    serverRevision,
  }) as unknown as LocalNode;

const setup = () => {
  const rows = createSharedRows([row('Row', 'a', '5')]);
  const server = { revision: 5 };
  const save = vi.fn(async (patch) => {
    if (patch.expectedRevision !== String(server.revision))
      throw new Error('changed');
    rows.saved('row', patch, String(++server.revision));
    return String(server.revision);
  });
  const edit = (change: (draft: LocalNode) => void) => {
    const transaction = createTransaction<LocalNode>({
      autoCommit: false,
      mutationFn: ({ transaction }) =>
        applySharedRecordTransaction(transaction, save),
    });
    transaction.mutate(() => rows.nodes.update('row', change));
    return transaction;
  };
  const rename = (name: string) =>
    edit((draft) => {
      if (draft.type === 'record') draft.name = name;
    });
  const note = (value: string) =>
    edit((draft) => {
      if (draft.type === 'record') draft.fields.note = { type: 'text', value };
    });
  return { ...rows, server, save, rename, note };
};

it('saves two boxes of one row after each other, without a conflict', async () => {
  const { nodes, rename, note } = setup();
  const first = rename('Row one');
  const second = note('b');
  await Promise.all([first.commit(), second.commit()]);
  expect(nodes.get('row')).toMatchObject({
    name: 'Row one',
    fields: { note: { value: 'b' } },
    serverRevision: '7',
  });
});

it('keeps what is being typed when the server answers', async () => {
  const { nodes, receive, note } = setup();
  const typing = note('ab');
  receive([row('Row', 'a', '5')]);
  expect(nodes.get('row')).toMatchObject({ fields: { note: { value: 'ab' } } });
  await typing.commit();
  // This answer was on its way before the save.
  receive([row('Row', 'a', '5')]);
  expect(nodes.get('row')).toMatchObject({ fields: { note: { value: 'ab' } } });
});

it('does not write over what somebody else has changed', async () => {
  const { nodes, receive, note, server } = setup();
  const typing = note('mine');
  server.revision = 9;
  receive([row('Row', 'theirs', '9')]);
  typing.isPersisted.promise.catch(() => {});
  await expect(typing.commit()).rejects.toThrow('changed');
  expect(nodes.get('row')).toMatchObject({
    fields: { note: { value: 'theirs' } },
  });
});
