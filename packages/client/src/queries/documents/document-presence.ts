export type DocumentPresence =
  | { revision: string | null }
  | 'unavailable'
  | 'denied';
export type DocumentPresenceInput = {
  type: 'document.presence';
  userId: string;
  documentId: string;
};
export type ConnectionInput = { type: 'workspace.connection'; userId: string };

declare module '@colanode/client/queries' {
  interface QueryMap {
    'document.presence': {
      input: DocumentPresenceInput;
      output: DocumentPresence;
    };
    'workspace.connection': { input: ConnectionInput; output: boolean };
  }
}
