import type {
  FieldChangeInput,
  FieldChangePreview,
  FieldChangeStatus,
} from '@colanode/core';

export type FieldChangeMutationInput = {
  type: 'field.change';
  userId: string;
} & (
  | { action: 'preview' | 'start'; change: FieldChangeInput }
  | { action: 'status' | 'cancel'; databaseId: string }
);

export type FieldChangeMutationOutput =
  | { action: 'preview'; preview: FieldChangePreview }
  | { action: 'start' | 'status' | 'cancel'; status: FieldChangeStatus };

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'field.change': {
      input: FieldChangeMutationInput;
      output: FieldChangeMutationOutput;
    };
  }
}
