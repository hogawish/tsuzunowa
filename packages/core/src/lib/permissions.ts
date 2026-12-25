import { NodeRole, WorkspaceKind, WorkspaceRole } from '@colanode/core';

export type UserInput = {
  userId: string;
  role: WorkspaceRole;
};

export const hasWorkspaceRole = (
  currentRole: WorkspaceRole,
  targetRole: WorkspaceRole
) => {
  if (targetRole === 'owner') {
    return currentRole === 'owner';
  }

  if (targetRole === 'admin') {
    return currentRole === 'admin' || currentRole === 'owner';
  }

  if (targetRole === 'collaborator') {
    return (
      currentRole === 'admin' ||
      currentRole === 'collaborator' ||
      currentRole === 'owner'
    );
  }

  if (targetRole === 'guest') {
    return (
      currentRole === 'admin' ||
      currentRole === 'owner' ||
      currentRole === 'collaborator' ||
      currentRole === 'guest'
    );
  }

  return false;
};

export type WorkspaceRoleDenial =
  | 'not-manager'
  | 'self'
  | 'owner-required'
  | 'personal-workspace';

/** Owners and admins are only made, changed and removed by an owner. */
export const findWorkspaceRoleGrantDenial = (
  actorRole: WorkspaceRole,
  role: WorkspaceRole,
  kind?: WorkspaceKind | null
): WorkspaceRoleDenial | null => {
  if (!hasWorkspaceRole(actorRole, 'admin')) return 'not-manager';
  if (hasWorkspaceRole(role, 'admin') && actorRole !== 'owner') {
    return 'owner-required';
  }
  if (role === 'owner' && kind === 'personal') return 'personal-workspace';
  return null;
};

/**
 * Why a role change is refused, or null when it is allowed. The server decides
 * with this, and the screen leaves out what it would refuse.
 */
export const findWorkspaceRoleChangeDenial = (change: {
  actor: UserInput;
  target: UserInput;
  role: WorkspaceRole;
  kind?: WorkspaceKind | null;
}): WorkspaceRoleDenial | null => {
  const { actor, target, role, kind } = change;
  if (!hasWorkspaceRole(actor.role, 'admin')) return 'not-manager';
  if (actor.userId === target.userId) return 'self';
  if (hasWorkspaceRole(target.role, 'admin') && actor.role !== 'owner') {
    return 'owner-required';
  }
  return findWorkspaceRoleGrantDenial(actor.role, role, kind);
};

export const hasNodeRole = (currentRole: NodeRole, targetRole: NodeRole) => {
  if (targetRole === 'admin') {
    return currentRole === 'admin';
  }

  if (targetRole === 'editor') {
    return currentRole === 'admin' || currentRole === 'editor';
  }

  if (targetRole === 'collaborator') {
    return (
      currentRole === 'admin' ||
      currentRole === 'editor' ||
      currentRole === 'collaborator'
    );
  }

  if (targetRole === 'viewer') {
    return (
      currentRole === 'admin' ||
      currentRole === 'editor' ||
      currentRole === 'collaborator' ||
      currentRole === 'viewer'
    );
  }

  return false;
};
