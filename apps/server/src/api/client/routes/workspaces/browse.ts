import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  ApiErrorCode,
  apiErrorOutputSchema,
  browseTableCursorSchema,
  browseTablePageSchema,
  browseViewListSchema,
  richTextContentSchema,
} from '@colanode/core';
import {
  browseKinds,
  readBrowseChildren,
  readBrowseNode,
  readBrowseRoots,
  readBrowseTablePage,
  readBrowseViews,
  saveBrowseDocument,
} from '@colanode/server/lib/browse';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,30}$/);
const workspaceParams = z.object({ workspaceId: id });
const nodeParams = workspaceParams.extend({ nodeId: id });
const querystring = z.object({ cursor: id.optional() });
const item = z.object({
  id: z.string(),
  kind: z.enum(browseKinds),
  name: z.string(),
  canEdit: z.boolean().optional(),
});
const page = z.object({ items: z.array(item), nextCursor: id.nullable() });
const tableParams = workspaceParams.extend({ databaseId: id, viewId: id });
const unavailable = {
  code: ApiErrorCode.NotFound,
  message: 'Node is unavailable.',
};

export const browseRoutes: FastifyPluginCallbackZod = (instance, _, done) => {
  instance.addHook('onRequest', (_request, reply, next) => {
    reply.header('Cache-Control', 'private, no-store');
    next();
  });
  instance.setErrorHandler((error, _request, reply) => {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === '57014'
    ) {
      return reply.code(503).send({
        code: ApiErrorCode.Unknown,
        message: 'The browse request timed out. Please try again.',
      });
    }
    throw error;
  });

  instance.get(
    '/',
    {
      schema: {
        params: workspaceParams,
        querystring,
        response: { 200: page, 403: apiErrorOutputSchema },
      },
    },
    async (request, reply) => {
      const roots = await readBrowseRoots(
        request.workspace,
        request.query.cursor
      );
      if (!roots) {
        return reply.code(403).send({
          code: ApiErrorCode.WorkspaceNoAccess,
          message: 'You do not have access to this workspace.',
        });
      }
      return roots;
    }
  );

  instance.get(
    '/:nodeId',
    {
      schema: {
        params: nodeParams,
        response: { 200: item, 404: apiErrorOutputSchema },
      },
    },
    async (request, reply) => {
      const node = await readBrowseNode(
        request.workspace,
        request.params.nodeId
      );
      if (!node) return reply.code(404).send(unavailable);
      return node;
    }
  );

  instance.patch(
    '/:nodeId/body',
    {
      bodyLimit: 8 * 1024 * 1024,
      schema: {
        params: nodeParams,
        body: z.object({
          operationId: z.uuid(),
          revision: z
            .string()
            .regex(/^\d{1,19}$/)
            .nullable(),
          content: richTextContentSchema,
        }),
      },
    },
    async (request, reply) => {
      const { operationId, revision, content } = request.body;
      const result = await saveBrowseDocument(
        request.workspace,
        request.params.nodeId,
        operationId,
        revision,
        content
      );
      if (result.status === 'unavailable')
        return reply.code(404).send(unavailable);
      if (result.status === 'conflict') {
        return reply.code(409).send({
          code: ApiErrorCode.BadRequest,
          message:
            'Could not save this version. Copy your changes and reopen the document.',
        });
      }
      return { revision: result.revision };
    }
  );

  instance.get(
    '/:nodeId/children',
    {
      schema: {
        params: nodeParams,
        querystring,
        response: { 200: page, 404: apiErrorOutputSchema },
      },
    },
    async (request, reply) => {
      const children = await readBrowseChildren(
        request.workspace,
        request.params.nodeId,
        request.query.cursor
      );
      if (!children) return reply.code(404).send(unavailable);
      return children;
    }
  );

  instance.get(
    '/:databaseId/views',
    {
      schema: {
        params: workspaceParams.extend({ databaseId: id }),
        querystring,
        response: { 200: browseViewListSchema, 404: apiErrorOutputSchema },
      },
    },
    async (request, reply) => {
      const views = await readBrowseViews(
        request.workspace,
        request.params.databaseId,
        request.query.cursor
      );
      if (!views) return reply.code(404).send(unavailable);
      return views;
    }
  );

  instance.get(
    '/:databaseId/views/:viewId/rows',
    {
      schema: {
        params: tableParams,
        querystring: z.strictObject({
          cursor: browseTableCursorSchema.optional(),
        }),
        response: {
          200: browseTablePageSchema,
          409: apiErrorOutputSchema,
          404: apiErrorOutputSchema,
          413: apiErrorOutputSchema,
          422: apiErrorOutputSchema,
        },
      },
    },
    async (request, reply) => {
      const result = await readBrowseTablePage(
        request.workspace,
        request.params.databaseId,
        request.params.viewId,
        request.query.cursor
      );
      if (!result) return reply.code(404).send(unavailable);
      if (result === 'view-changed') {
        return reply.code(409).send({
          code: ApiErrorCode.ValidationError,
          message:
            'The saved view or the previous row changed. Open the first page again.',
        });
      }
      if (result === 'unsupported') {
        return reply.code(422).send({
          code: ApiErrorCode.ValidationError,
          message:
            'This saved view uses settings unavailable in on-demand reading.',
        });
      }
      if (result === 'too-large') {
        return reply.code(413).send({
          code: ApiErrorCode.ValidationError,
          message: 'This table page exceeds the size limit.',
        });
      }
      return result;
    }
  );

  done();
};
