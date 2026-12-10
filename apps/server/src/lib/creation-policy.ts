import { hasWorkspaceRole, WorkspaceStatus } from '@colanode/core';
import { config } from '@colanode/server/lib/config';
import type { WorkspaceContext } from '@colanode/server/types/api';

export const canCreateWorkspace = (accountId: string): boolean => {
  const { creation, allowedCreatorAccountIds } = config.workspace;
  return creation === 'all' || allowedCreatorAccountIds.includes(accountId);
};

export const canCreateSpace = ({ status, user }: WorkspaceContext): boolean => {
  if (
    status !== WorkspaceStatus.Active ||
    !hasWorkspaceRole(user.role, 'collaborator')
  ) {
    return false;
  }
  const { spaceCreation, allowedSpaceCreatorUserIds } = config.workspace;
  switch (spaceCreation) {
    case 'members':
      return true;
    case 'admins':
      return hasWorkspaceRole(user.role, 'admin');
    case 'allowlist':
      return allowedSpaceCreatorUserIds.includes(user.id);
  }
};
