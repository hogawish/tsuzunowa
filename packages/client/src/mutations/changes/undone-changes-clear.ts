export type UndoneChangesClearMutationInput = {
  type: 'undone.changes.clear';
  userId: string;
  ids: string[];
};

export type UndoneChangesClearMutationOutput = {
  success: boolean;
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'undone.changes.clear': {
      input: UndoneChangesClearMutationInput;
      output: UndoneChangesClearMutationOutput;
    };
  }
}
