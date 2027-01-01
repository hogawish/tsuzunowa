import { useContext } from 'react';

import { LocalRecordNode } from '@colanode/client/types';
import { NodeRole, hasNodeRole } from '@colanode/core';
import { useDatabase } from '@colanode/ui/contexts/database';
import { NodeContext } from '@colanode/ui/contexts/node';
import {
  RecordContext,
  type SaveSharedRecord,
} from '@colanode/ui/contexts/record';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

export const RecordProvider = ({
  record,
  role,
  saveSharedRecord,
  children,
}: {
  record: LocalRecordNode;
  role: NodeRole;
  saveSharedRecord?: SaveSharedRecord;
  children: React.ReactNode;
}) => {
  const workspace = useWorkspace();
  const database = useDatabase();
  const archived = !!useContext(NodeContext)?.archived;

  const canEdit =
    !record.publicationId &&
    !archived &&
    (database.shared
      ? !!saveSharedRecord && !database.isLocked
      : record.createdBy === workspace.userId || hasNodeRole(role, 'editor'));

  return (
    <RecordContext.Provider
      value={{
        id: record.id,
        name: record.name,
        avatar: record.avatar,
        fields: record.fields,
        createdBy: record.createdBy,
        createdAt: record.createdAt,
        updatedBy: record.updatedBy,
        updatedAt: record.updatedAt,
        databaseId: record.databaseId,
        localRevision: record.localRevision,
        canEdit,
        saveSharedRecord,
      }}
    >
      {children}
    </RecordContext.Provider>
  );
};
