import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import { ApiErrorCode, apiErrorOutputSchema } from '@colanode/core';
import {
  browseKinds,
  readBrowseChildren,
  readBrowseNode,
  readBrowseRoots,
} from '@colanode/server/lib/browse';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,30}$/);
const workspaceParams = z.object({ workspaceId: id });
const nodeParams = workspaceParams.extend({ nodeId: id });
const querystring = z.object({ cursor: id.optional() });
const item = z.object({
  id: z.string(),
  kind: z.enum(browseKinds),
  name: z.string(),
});
const page = z.object({ items: z.array(item), nextCursor: id.nullable() });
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

  done();
};
