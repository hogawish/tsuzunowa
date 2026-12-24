import type { FieldAttributes, SelectOptionAttributes } from '@colanode/core';

export type DatabaseOptionsAddMutationInput = {
  type: 'database.options.add';
  userId: string;
  databaseId: string;
  columns: {
    id: string;
    /** The column has to be this one still, or nothing is added. */
    name: string;
    type: FieldAttributes['type'];
    options: SelectOptionAttributes[];
  }[];
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'database.options.add': {
      input: DatabaseOptionsAddMutationInput;
      output: { success: boolean };
    };
  }
}
