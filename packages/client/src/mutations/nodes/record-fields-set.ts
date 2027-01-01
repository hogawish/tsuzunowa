import type { FieldValue } from '@colanode/core';

/** What to do with one field of each of the records. */
export type RecordFieldsChange =
  /** Null empties the cells. */
  | { action: 'set'; value: FieldValue | null }
  /** Puts options in the cells or takes them out, and leaves the others. */
  | { action: 'add' | 'remove'; optionIds: string[] };

/** The most records that one request changes. */
export const RECORDS_PER_CHANGE = 100;

/** Changes one field of many records at once. */
export type RecordFieldsSetMutationInput = {
  type: 'record.fields.set';
  userId: string;
  databaseId: string;
  recordIds: string[];
  fieldId: string;
  change: RecordFieldsChange;
};

export type RecordFieldsSetMutationOutput = {
  /**
   * How many milliseconds the server takes no more requests for, when what is
   * needed for these records could not be asked for. None of them was changed
   * then.
   */
  waitFor: number;
  /** The records that were left as they are. */
  failures: { id: string; reason: string }[];
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'record.fields.set': {
      input: RecordFieldsSetMutationInput;
      output: RecordFieldsSetMutationOutput;
    };
  }
}
