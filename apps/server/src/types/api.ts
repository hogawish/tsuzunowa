import {
  type NodeAttributes,
  type WorkspaceKind,
  WorkspaceRole,
  WorkspaceStatus,
} from '@colanode/core';

export type AccountContext = {
  id: string;
  deviceId: string;
};

export type WorkspaceContext = {
  id: string;
  maxFileSize?: string | null;
  kind?: WorkspaceKind | null;
  status: WorkspaceStatus;
  /** What may still be added while it is being moved in. */
  moveAllowance?: (attributes: NodeAttributes) => boolean;
  user: {
    id: string;
    accountId: string;
    role: WorkspaceRole;
    groupRoles?: Record<string, import('@colanode/core').NodeRole>;
  };
};

export type ClientType = 'web' | 'desktop';

export type ClientContext = {
  ip: string;
  platform: string;
  version: string;
  type: ClientType;
};
