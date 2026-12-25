import { generateKeyBetween } from 'fractional-indexing-jittered';

import { Node, NodeAttributes, NodeRole, NodeType } from '@colanode/core';

/**
 * Only a space or a chat says who may open it. Everything inside one follows
 * it, so the same key on any other node grants nothing.
 */
export const nodeTypeHasCollaborators = (type: NodeType): boolean =>
  type === 'space' || type === 'chat';

export const extractNodeCollaborators = (
  attributes: NodeAttributes | NodeAttributes[]
): Record<string, NodeRole> => {
  const items = Array.isArray(attributes) ? attributes : [attributes];
  const collaborators: Record<string, NodeRole> = {};

  for (const item of items) {
    if (
      nodeTypeHasCollaborators(item.type) &&
      'collaborators' in item &&
      item.collaborators
    ) {
      for (const [collaboratorId, role] of Object.entries(item.collaborators)) {
        collaborators[collaboratorId] = role as NodeRole;
      }
    }
  }

  return collaborators;
};

export const extractNodeName = (attributes: NodeAttributes): string | null => {
  if ('name' in attributes && attributes.name) {
    return attributes.name as string;
  }

  return null;
};

export const extractNodeAvatar = (
  attributes: NodeAttributes
): string | null => {
  if ('avatar' in attributes && attributes.avatar) {
    return attributes.avatar as string;
  }

  return null;
};

export const extractNodeRole = (
  tree: Node | Node[],
  collaboratorId: string,
  groupRoles: Record<string, NodeRole> = {}
): NodeRole | null => {
  const nodes = Array.isArray(tree) ? tree : [tree];
  let role: NodeRole | null = null;
  for (const node of nodes) {
    const collaborators = extractNodeCollaborators(node);
    const collaboratorRole = collaborators[collaboratorId];
    if (collaboratorRole) {
      role = collaboratorRole;
    }
  }

  // Preserve individual inheritance, then combine independent group allows.
  const ranks: Record<NodeRole, number> = {
    viewer: 1,
    collaborator: 2,
    editor: 3,
    admin: 4,
  };
  for (const node of nodes) {
    const groupRole = groupRoles[node.id];
    if (groupRole && (!role || ranks[groupRole] > ranks[role]))
      role = groupRole;
  }
  return role;
};

export const generateFractionalIndex = (
  previous?: string | null,
  next?: string | null
) => {
  const lower = previous === undefined ? null : previous;
  const upper = next === undefined ? null : next;

  return generateKeyBetween(lower, upper);
};
