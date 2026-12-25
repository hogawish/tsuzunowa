import { WorkspaceKind, WorkspaceRole, WorkspaceStatus } from '@colanode/core';

export type Workspace = {
  /** Whether the local service for this saved entry could be opened. */
  localAvailable?: boolean;
  userId: string;
  workspaceId: string;
  name: string;
  description?: string | null;
  avatar?: string | null;
  accountId: string;
  role: WorkspaceRole;
  maxFileSize?: string | null;
  status: WorkspaceStatus;
  /** Not known until the account has synced once. */
  kind?: WorkspaceKind | null;
};

export type SidebarMenuType = 'chats' | 'spaces' | 'settings';
