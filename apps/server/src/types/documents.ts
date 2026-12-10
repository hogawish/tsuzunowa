import type { Transaction } from 'kysely';

import { DocumentContent } from '@colanode/core';
import { DatabaseSchema, SelectDocument } from '@colanode/server/data/schema';

export type CreateDocumentInput = {
  nodeId: string;
  content: DocumentContent;
  userId: string;
  workspaceId: string;
};

export type CreateDocumentOutput = {
  document: SelectDocument;
};

export type UpdateDocumentInput = {
  documentId: string;
  userId: string;
  workspaceId: string;
  expectedRevision?: string | null;
  authorize?: (
    trx: Transaction<DatabaseSchema>,
    updateRootId: string
  ) => Promise<boolean>;
  updater: (content: DocumentContent) => DocumentContent | null;
};
