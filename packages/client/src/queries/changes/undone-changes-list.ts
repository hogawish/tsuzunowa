import { StoredUndoneChange } from '@colanode/client/types/undone-changes';

export type UndoneChangesListQueryInput = {
  type: 'undone.changes.list';
  userId: string;
};

declare module '@colanode/client/queries' {
  interface QueryMap {
    'undone.changes.list': {
      input: UndoneChangesListQueryInput;
      output: StoredUndoneChange[];
    };
  }
}
