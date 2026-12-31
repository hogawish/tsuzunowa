// Modified: update one record field using the latest local attributes.
import type { FieldValue } from '@colanode/core';

export type RecordFieldSetMutationInput = {
  type: 'record.field.set';
  userId: string;
  recordId: string;
  databaseId: string;
  fieldId: string;
  /**
   * What the person saw when they chose the value. Null is an empty cell. A tab
   * with an older app leaves it out, and its value is written as a whole.
   */
  before?: FieldValue | null;
  value: FieldValue | null;
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'record.field.set': {
      input: RecordFieldSetMutationInput;
      output: { success: boolean };
    };
  }
}
