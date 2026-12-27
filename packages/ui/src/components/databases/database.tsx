import { ReactNode, useCallback, useContext } from 'react';

import { LocalDatabaseNode } from '@colanode/client/types';
import { NodeRole, hasNodeRole } from '@colanode/core';
import { DatabaseContext } from '@colanode/ui/contexts/database';
import { NodeContext } from '@colanode/ui/contexts/node';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useArchivedContents } from '@colanode/ui/hooks/use-archived-contents';

interface DatabaseProps {
  database: LocalDatabaseNode;
  role: NodeRole;
  shared?: boolean;
  children: ReactNode;
}

export const Database = ({
  database,
  role,
  shared = false,
  children,
}: DatabaseProps) => {
  const workspace = useWorkspace();
  const archived = !!useContext(NodeContext)?.archived;
  // Its rows, also where a page shows it.
  useArchivedContents(workspace.userId, database.id, archived && !shared);

  const canEdit =
    !shared && !database.publicationId && hasNodeRole(role, 'editor');
  const isLocked = database.locked ?? false;
  const canCreateRecord = canEdit;

  const toggleLock = useCallback(() => {
    if (!canEdit) {
      return;
    }

    const nodes = workspace.collections.nodes;
    nodes.update(database.id, (draft) => {
      if (draft.type !== 'database') {
        return;
      }

      const currentLocked = draft.locked ?? false;
      draft.locked = !currentLocked;
    });
  }, [canEdit, database.id, workspace.userId]);

  return (
    <DatabaseContext.Provider
      value={{
        id: database.id,
        name: database.name,
        nameField: database.nameField,
        role,
        shared,
        fields: Object.values(database.fields),
        canEdit: canEdit,
        isLocked,
        canCreateRecord,
        rootId: database.rootId,
        toggleLock,
      }}
    >
      {children}
    </DatabaseContext.Provider>
  );
};
