import { useContext } from 'react';

import { LocalRecordNode } from '@colanode/client/types';
import { NodeRole, hasNodeRole } from '@colanode/core';
import { useDatabase } from '@colanode/ui/contexts/database';
import { NodeContext } from '@colanode/ui/contexts/node';
import {
  RecordContext,
  type SaveSharedRecord,
  type SharedRecordDraft,
  type SharedRecordDraftEdit,
} from '@colanode/ui/contexts/record';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { sharedRecordDraftFields } from '@colanode/ui/lib/shared-rows';

export const RecordProvider = ({
  record,
  role,
  saveSharedRecord,
  sharedDraft,
  onSharedEdit,
  isSharedView,
  children,
}: {
  record: LocalRecordNode;
  role: NodeRole;
  saveSharedRecord?: SaveSharedRecord;
  sharedDraft?: SharedRecordDraftEdit;
  onSharedEdit?: (changes: SharedRecordDraft) => void;
  isSharedView?: boolean;
  children: React.ReactNode;
}) => {
  const workspace = useWorkspace();
  const database = useDatabase();
  const archived = !!useContext(NodeContext)?.archived;

  const canEdit =
    !record.locked &&
    !record.publicationId &&
    !archived &&
    (database.shared
      ? !!saveSharedRecord && !database.isLocked
      : record.createdBy === workspace.userId || hasNodeRole(role, 'editor'));

  return (
    <RecordContext.Provider
      value={{
        id: record.id,
        name: sharedDraft?.changes.name ?? record.name,
        avatar: record.avatar,
        fields: sharedDraft
          ? sharedRecordDraftFields(record.fields, sharedDraft.changes.fields)
          : record.fields,
        createdBy: record.createdBy,
        createdAt: record.createdAt,
        updatedBy: record.updatedBy,
        updatedAt: record.updatedAt,
        databaseId: record.databaseId,
        localRevision: record.localRevision,
        locked: !!record.locked,
        canEdit,
        saveSharedRecord,
        sharedDraft,
        onSharedEdit,
        isSharedView,
      }}
    >
      {children}
    </RecordContext.Provider>
  );
};
