import type { RichTextContent } from '@colanode/core';

export type WorkspaceBrowseSaveInput = {
  type: 'workspace.browse.save';
  userId: string;
  documentId: string;
  operationId: string;
  revision: string | null;
  content: RichTextContent;
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'workspace.browse.save': {
      input: WorkspaceBrowseSaveInput;
      output: { revision: string };
    };
  }
}
