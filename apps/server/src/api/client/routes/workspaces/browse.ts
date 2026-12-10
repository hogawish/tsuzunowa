import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  ApiErrorCode,
  apiErrorOutputSchema,
  browseBoardColumnCursorSchema,
  browseBoardColumnIdSchema,
  browseBoardColumnsSchema,
  browseBoardPageSchema,
  browseBoardRowCursorSchema,
  browseBoardVersionSchema,
  browseTableCursorSchema,
  browseTablePageSchema,
  browseViewListSchema,
  IdType,
  isIdOfType,
  richTextContentSchema,
} from '@colanode/core';
import {
  browseKinds,
  createBrowseChild,
  readBrowseBoardColumns,
  readBrowseChildren,
  readBrowseNode,
  readBrowseRoots,
  readBrowseRowsPage,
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
  createChild: z.enum(['page', 'record']).optional(),
});
const page = z.object({ items: z.array(item), nextCursor: id.nullable() });
const tableParams = workspaceParams.extend({ databaseId: id, viewId: id });
const unavailable = {
  code: ApiErrorCode.NotFound,
  message: 'Node is unavailable.',
};

const viewErrors = {
  404: apiErrorOutputSchema,
  409: apiErrorOutputSchema,
  413: apiErrorOutputSchema,
  422: apiErrorOutputSchema,
};

const viewFailure = (
  failure: 'view-changed' | 'too-large' | 'unsupported' | null
) => {
  if (!failure) return { status: 404, body: unavailable } as const;
  const code = ApiErrorCode.ValidationError;
  if (failure === 'view-changed')
    return {
      status: 409,
      body: {
        code,
        message:
          'The saved view or a previous record changed. Open the first page again.',
      },
    } as const;
  if (failure === 'too-large')
    return {
      status: 413,
      body: {
        code,
        message: 'The saved view or record exceeds the on-demand size limit.',
      },
    } as const;
  return {
    status: 422,
    body: {
      code,
      message:
        'This saved view uses settings unavailable in on-demand reading.',
    },
  } as const;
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

  instance.post(
    '/:nodeId/children',
    {
      bodyLimit: 8192,
      schema: {
        params: nodeParams,
        body: z
          .strictObject({
            nodeId: z.string().regex(/^[0-7][0-9a-hjkmnp-tv-z]{25}(pg|rc)$/),
            kind: z.enum(['page', 'record']),
            name: z.string().trim().min(1).max(256),
          })
          .refine(({ nodeId, kind }) =>
            isIdOfType(nodeId, kind === 'page' ? IdType.Page : IdType.Record)
          ),
        response: {
          200: z.object({ nodeId: id }),
          404: apiErrorOutputSchema,
          409: apiErrorOutputSchema,
          503: apiErrorOutputSchema,
        },
      },
    },
    async (request, reply) => {
      const result = await createBrowseChild(
        request.workspace,
        request.params.nodeId,
        request.body
      );
      if (result.status === 'unavailable')
        return reply.code(404).send(unavailable);
      if (result.status === 'conflict')
        return reply.code(409).send({
          code: ApiErrorCode.BadRequest,
          message: 'This creation request conflicts with an existing item.',
        });
      if (result.status === 'retry')
        return reply.code(503).send({
          code: ApiErrorCode.Unknown,
          message: 'Could not confirm creation. Try again.',
        });
      return { nodeId: request.body.nodeId };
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
        response: { 200: browseTablePageSchema, ...viewErrors },
      },
    },
    async (request, reply) => {
      const result = await readBrowseRowsPage(
        request.workspace,
        request.params.databaseId,
        request.params.viewId,
        { layout: 'table' },
        request.query.cursor
      );
      if (result && typeof result === 'object') return result;
      const error = viewFailure(result);
      return reply.code(error.status).send(error.body);
    }
  );

  instance.get(
    '/:databaseId/views/:viewId/board',
    {
      schema: {
        params: tableParams,
        querystring: z.strictObject({
          cursor: browseBoardColumnCursorSchema.optional(),
        }),
        response: { 200: browseBoardColumnsSchema, ...viewErrors },
      },
    },
    async (request, reply) => {
      const result = await readBrowseBoardColumns(
        request.workspace,
        request.params.databaseId,
        request.params.viewId,
        request.query.cursor
      );
      if (result && typeof result === 'object') return result;
      const error = viewFailure(result);
      return reply.code(error.status).send(error.body);
    }
  );

  instance.get(
    '/:databaseId/views/:viewId/board/rows',
    {
      schema: {
        params: tableParams,
        querystring: z.strictObject({
          version: browseBoardVersionSchema,
          column: browseBoardColumnIdSchema,
          cursor: browseBoardRowCursorSchema.optional(),
        }),
        response: { 200: browseBoardPageSchema, ...viewErrors },
      },
    },
    async (request, reply) => {
      const result = await readBrowseRowsPage(
        request.workspace,
        request.params.databaseId,
        request.params.viewId,
        {
          layout: 'board',
          version: request.query.version,
          column: request.query.column || null,
        },
        request.query.cursor
      );
      if (result && typeof result === 'object') return result;
      const error = viewFailure(result);
      return reply.code(error.status).send(error.body);
    }
  );

  done();
};
