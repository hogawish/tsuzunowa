import { createContext, useContext } from 'react';

import { FieldValue } from '@colanode/core';
import type { SharedRecordPatch } from '@colanode/client/mutations';

export type SaveSharedRecord = (
  patch: Omit<SharedRecordPatch, 'rootId' | 'databaseId'>
) => Promise<string>;

interface RecordContext {
  id: string;
  name: string;
  avatar?: string | null;
  fields: Record<string, FieldValue>;
  createdBy: string;
  createdAt: string;
  updatedBy?: string | null;
  updatedAt?: string | null;
  databaseId: string;
  canEdit: boolean;
  localRevision: string;
  saveSharedRecord?: SaveSharedRecord;
}

export const RecordContext = createContext<RecordContext>({} as RecordContext);

export const useRecord = () => useContext(RecordContext);
