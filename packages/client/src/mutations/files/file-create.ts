export type FileCreateMutationInput = {
  type: 'file.create';
  userId: string;
  parentId: string;
  tempFileId: string;
  /** The id the file gets. Asking again with the same id makes no second one. */
  fileId?: string;
};

export type FileCreateMutationOutput = {
  id: string | null;
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'file.create': {
      input: FileCreateMutationInput;
      output: FileCreateMutationOutput;
    };
  }
}
