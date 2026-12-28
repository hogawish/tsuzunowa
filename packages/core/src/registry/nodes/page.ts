import { z } from 'zod/v4';

import { extractNodeRole } from '@colanode/core/lib/nodes';
import { hasNodeRole } from '@colanode/core/lib/permissions';
import { richTextContentSchema } from '@colanode/core/registry/documents/rich-text';
import { NodeModel } from '@colanode/core/registry/nodes/core';
import { nodeMetadataSchema } from '@colanode/core/registry/nodes/metadata';

export const pageAttributesSchema = z.object({
  type: z.literal('page'),
  metadata: nodeMetadataSchema.optional(),
  publicationId: z.string().min(1).optional(),
  name: z.string(),
  avatar: z.string().nullable().optional(),
  parentId: z.string(),
  /** Set to keep the page itself from being changed by accident. */
  locked: z.boolean().nullable().optional(),
});

export type PageAttributes = z.infer<typeof pageAttributesSchema>;

export const pageModel: NodeModel = {
  type: 'page',
  attributesSchema: pageAttributesSchema,
  documentSchema: richTextContentSchema,
  canCreate: (context) => {
    if (
      context.tree.some((n) => 'publicationId' in n && !!n.publicationId) ||
      ('publicationId' in context.attributes &&
        !!context.attributes.publicationId)
    )
      return false;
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

    return hasNodeRole(role, 'editor');
  },
  canUpdateAttributes: (context) => {
    if (context.tree.some((n) => 'publicationId' in n && !!n.publicationId))
      return false;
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

    return hasNodeRole(role, 'editor');
  },
  canUpdateDocument: (context) => {
    if (context.tree.some((n) => 'publicationId' in n && !!n.publicationId))
      return false;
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

    return hasNodeRole(role, 'editor');
  },
  canDelete: (context) => {
    if (context.tree.some((n) => 'publicationId' in n && !!n.publicationId))
      return false;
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
  extractText: (id, attributes) => {
    if (attributes.type !== 'page') {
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
