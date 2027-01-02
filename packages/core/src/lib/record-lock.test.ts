import { expect, it } from 'vitest';

import { recordAttributesSchema } from '@colanode/core/registry/nodes/record';
it('keeps record locks optional for existing records', () => {
  const row = {
    type: 'record',
    parentId: 'db',
    databaseId: 'db',
    name: 'Example',
    fields: {},
  };
  expect(recordAttributesSchema.parse(row)).toEqual(row);
  for (const locked of [true, false, null])
    expect(recordAttributesSchema.parse({ ...row, locked }).locked).toBe(
      locked
    );
  expect(
    recordAttributesSchema.safeParse({ ...row, locked: 'false' }).success
  ).toBe(false);
});
