export type DocumentUpdateMutationInput = {
  type: 'document.update';
  userId: string;
  documentId: string;
  update: string;
  /** What the window that made this edit can work with. See `BODY_FORM`. */
  form?: number;
};

export type DocumentUpdateMutationOutput = {
  success: boolean;
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'document.update': {
      input: DocumentUpdateMutationInput;
      output: DocumentUpdateMutationOutput;
    };
  }
}
