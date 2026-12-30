// Added in the Tsuzunowa fork.
import type { NodeRole } from '@colanode/core/registry/nodes/core';
import type {
  AccessHistoryEntry,
  AccessState,
} from '@colanode/core/types/access-monitor';
import type { WorkspaceRole } from '@colanode/core/types/workspaces';

// What people read for each role. The values themselves are stored, synced and
// used by the API, Agents and CSV imports, so they stay as they are. `admin`
// and `collaborator` exist in a workspace and in a space, and mean different
// things there: always name a role with the function for the place it is from.

export interface RoleText {
  name: string;
  /** What the role allows. Keep it in step with the permission checks. */
  description: string;
}

/** Roles in a space, strongest first. */
export const spaceRoleTexts: Record<NodeRole, RoleText> = {
  admin: {
    name: 'Space admin',
    description: 'Can edit content, manage access and delete the space',
  },
  editor: {
    name: 'Editor',
    description: 'Can create and edit content',
  },
  collaborator: {
    name: 'Contributor',
    description: 'Can view content and send messages in channels',
  },
  viewer: {
    name: 'Viewer',
    description: 'Can view content',
  },
};

/** Roles in a workspace, strongest first. */
export const workspaceRoleTexts: Record<WorkspaceRole, RoleText> = {
  owner: {
    name: 'Owner',
    description:
      'Can change workspace settings, choose owners and admins, and delete the workspace',
  },
  admin: {
    name: 'Admin',
    description: 'Can invite people and manage members, guests and groups',
  },
  collaborator: {
    name: 'Member',
    description: 'Can use the spaces they join, as their role there allows',
  },
  guest: {
    name: 'Guest',
    description:
      'Can use what is shared with them, but not create spaces or see email addresses',
  },
  none: {
    name: 'No access',
    description: 'Cannot open the workspace',
  },
};

/** Access given by sharing a page, by a group, or by an invitation. */
export const shareRoleNames: Record<'viewer' | 'editor', string> = {
  viewer: 'Can view',
  editor: 'Can edit',
};

// A newer server may send a role that this app does not know. Show it as is.
export const getWorkspaceRoleName = (role: WorkspaceRole): string =>
  workspaceRoleTexts[role]?.name ?? role;

export const getSpaceRoleName = (role: NodeRole): string =>
  spaceRoleTexts[role]?.name ?? role;

/**
 * The role someone has on an item. Pages and the like follow their space. Both
 * people in a chat are its admins, and a chat is not a space.
 */
export const getItemRoleName = (
  itemType: string | undefined,
  role: NodeRole
): string =>
  itemType === 'chat' && role === 'admin' ? 'Admin' : getSpaceRoleName(role);

/** The role in one side of an access history entry, if it has one. */
export const getRecordedRoleName = (
  entry: Pick<AccessHistoryEntry, 'kind' | 'target'>,
  state: AccessState | null
): string | null => {
  const role = state?.role;
  if (typeof role !== 'string') return null;
  return entry.kind === 'workspace_role'
    ? getWorkspaceRoleName(role as WorkspaceRole)
    : getItemRoleName(entry.target?.type, role as NodeRole);
};
