import { createContext, useContext } from 'react';

import { WorkspaceKind, WorkspaceRole } from '@colanode/core';
import { WorkspaceCollections } from '@colanode/ui/collections';

interface WorkspaceContext {
  workspaceId: string;
  accountId: string;
  userId: string;
  role: WorkspaceRole;
  kind?: WorkspaceKind | null;
  readOnDemand?: boolean;
  groupRoles?: Record<string, import('@colanode/core').NodeRole>;
  collections: Pick<WorkspaceCollections, keyof WorkspaceCollections>;
}

export const WorkspaceContext = createContext<WorkspaceContext>(
  {} as WorkspaceContext
);

export const useWorkspace = () => useContext(WorkspaceContext);
