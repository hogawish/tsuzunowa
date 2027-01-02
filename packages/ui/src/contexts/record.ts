import { createContext, useContext } from 'react';

import type {
  SharedRecordConflict,
  SharedRecordPatch,
} from '@colanode/client/mutations';
import { FieldValue } from '@colanode/core';

export type SaveSharedRecord = (
  patch: Omit<SharedRecordPatch, 'rootId' | 'databaseId'>
) => Promise<string>;

export type SharedRecordDraft = Pick<SharedRecordPatch, 'name' | 'fields'>;
export type SharedRecordDraftEdit = {
  changes: SharedRecordDraft;
  current: SharedRecordConflict;
  change: (patch: SharedRecordDraft) => void;
};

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
  locked?: boolean | null;
  canEdit: boolean;
  localRevision: string;
  saveSharedRecord?: SaveSharedRecord;
  sharedDraft?: SharedRecordDraftEdit;
  /** Hears of each change at once. A save that fails takes back later ones. */
  onSharedEdit?: (changes: SharedRecordDraft) => void;
  /** Opened from a shared database, where names have to be asked for. */
  isSharedView?: boolean;
}

export const RecordContext = createContext<RecordContext>({} as RecordContext);

export const useRecord = () => useContext(RecordContext);
