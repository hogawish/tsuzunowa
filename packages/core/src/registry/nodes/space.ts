import { z } from 'zod/v4';

import { extractNodeRole } from '@colanode/core/lib/nodes';
import { hasNodeRole, hasWorkspaceRole } from '@colanode/core/lib/permissions';
import { NodeModel, nodeRoleEnum } from '@colanode/core/registry/nodes/core';
import { nodeMetadataSchema } from '@colanode/core/registry/nodes/metadata';

export const spaceChildAttributesSchema = z.object({
  id: z.string(),
  index: z.string().optional().nullable(),
  archived: z.boolean().optional(),
});

export type SpaceChildAttributes = z.infer<typeof spaceChildAttributesSchema>;

export const spaceAttributesSchema = z.object({
  type: z.literal('space'),
  metadata: nodeMetadataSchema.optional(),
  name: z.string(),
  description: z.string().nullable().optional(),
  tags: z.array(z.string()).optional(),
  avatar: z.string().nullable().optional(),
  collaborators: z.record(z.string(), nodeRoleEnum),
  visibility: z.enum(['public', 'private']).default('private'),
  children: z.record(z.string(), spaceChildAttributesSchema).optional(),
  pageReferences: z.record(z.string(), z.literal(true)).optional(),
});

export type SpaceAttributes = z.infer<typeof spaceAttributesSchema>;

export const spaceModel: NodeModel = {
  type: 'space',
  attributesSchema: spaceAttributesSchema,
  canCreate: (context) => {
    if (context.tree.length > 0) {
      return false;
    }

    if (!hasWorkspaceRole(context.user.role, 'collaborator')) {
      return false;
    }

    if (context.attributes.type !== 'space') {
      return false;
    }

    const collaborators = context.attributes.collaborators;
    if (Object.keys(collaborators).length === 0) {
      return false;
    }

    if (collaborators[context.user.id] !== 'admin') {
      return false;
    }

    return true;
  },
  canUpdateAttributes: (context) => {
    if (context.tree.length === 0) {
      return false;
    }

    const role = extractNodeRole(
      context.tree,
      context.user.id,
      context.user.groupRoles
    );
    if (!role) {
      return false;
    }

    return hasNodeRole(role, 'admin');
  },
  canUpdateDocument: () => {
    return false;
  },
  canDelete: (context) => {
    if (context.tree.length === 0) {
      return false;
    }

    const role = extractNodeRole(
      context.tree,
      context.user.id,
      context.user.groupRoles
    );
    if (!role) {
      return false;
    }

    return hasNodeRole(role, 'admin');
  },
  canReact: () => {
    return false;
  },
  extractText: (_, attributes) => {
    if (attributes.type !== 'space') {
      throw new Error('Invalid node type');
    }

    return {
      name: attributes.name,
      attributes: null,
    };
  },
  extractMentions: () => {
    return [];
  },
};
