import { screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import type { FieldAttributes } from '@colanode/core';
import { RecordAttributes } from '@colanode/ui/components/records/record-attributes';
import { RecordProvider } from '@colanode/ui/components/records/record-provider';
import { useDatabase } from '@colanode/ui/contexts/database';

import {
  mountDatabase,
  testRecord,
  unmountDatabase,
} from '../helpers/database';

vi.mock('@colanode/ui/hooks/use-metadata', () => ({
  useMetadata: () => [undefined, vi.fn()],
}));
vi.mock('@colanode/ui/components/records/record-avatar', () => ({
  RecordAvatar: () => null,
}));

afterEach(unmountDatabase);

it('shows the fields in order without reordering them for the table', async () => {
  const field = (id: string, name: string, index: string): FieldAttributes => ({
    id,
    type: 'text',
    name,
    index,
  });
  let fields: FieldAttributes[] = [];
  // The table takes another order of the fields for another set of rows.
  const Table = () => {
    fields = useDatabase().fields;
    return null;
  };
  const record = testRecord('a', 'Shot 1');
  await mountDatabase({
    fields: [field('later', 'Later', 'a1'), field('first', 'First', 'a0')],
    records: [record],
    children: (
      <>
        <Table />
        <RecordProvider record={record as never} role="admin">
          <RecordAttributes />
        </RecordProvider>
      </>
    ),
  });
  const first = await screen.findByText('First');
  expect(
    first.compareDocumentPosition(screen.getByText('Later')) &
      Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
  expect(fields.map(({ id }) => id)).toEqual(['later', 'first']);
});
