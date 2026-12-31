export type FileCreateMutationInput = {
  type: 'file.create';
  userId: string;
  parentId: string;
  tempFileId: string;
  /**
   * The id the file gets. A file that has it already is not created again; it
   * only gets its content when that never arrived.
   */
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
