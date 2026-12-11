export type DocumentOutboxGetQueryInput = {
  type: 'document.outbox.get';
  documentId: string;
  userId: string;
};

declare module '@colanode/client/queries' {
  interface QueryMap {
    'document.outbox.get': {
      input: DocumentOutboxGetQueryInput;
      output: boolean;
    };
  }
}
