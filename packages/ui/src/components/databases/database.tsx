import { ReactNode, useCallback, useContext } from 'react';

import { LocalDatabaseNode } from '@colanode/client/types';
import { NodeRole, hasNodeRole, type RollupResults } from '@colanode/core';
import { DatabaseContext } from '@colanode/ui/contexts/database';
import { NodeContext } from '@colanode/ui/contexts/node';
import { RollupProvider } from '@colanode/ui/contexts/rollups';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useArchivedContents } from '@colanode/ui/hooks/use-archived-contents';
import type { SharedRows } from '@colanode/ui/lib/shared-rows';

interface DatabaseProps {
  database: LocalDatabaseNode;
  role: NodeRole;
  shared?: boolean;
  partialShare?: {
    rootId: string;
    canEdit: boolean;
    reload: () => void;
    saved: SharedRows['saved'];
    stored: SharedRows['stored'];
  };
  /** The rollups of a shared database, which holds none of the rows behind. */
  rollups?: RollupResults;
  children: ReactNode;
}

export const Database = ({
  database,
  role,
  shared = false,
  partialShare,
  rollups,
  children,
}: DatabaseProps) => {
  const workspace = useWorkspace();
  const archived = !!useContext(NodeContext)?.archived;
  // Its rows, also where a page shows it.
  useArchivedContents(workspace.userId, database.id, archived && !shared);

  const canEdit =
    !shared && !database.publicationId && hasNodeRole(role, 'editor');
  const fields = Object.values(database.fields);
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
        partialShare,
        fields,
        canEdit: canEdit,
        isLocked,
        canCreateRecord,
        rootId: database.rootId,
        toggleLock,
      }}
    >
      <RollupProvider
        databaseId={database.id}
        fields={fields}
        results={rollups}
      >
        {children}
      </RollupProvider>
    </DatabaseContext.Provider>
  );
};
