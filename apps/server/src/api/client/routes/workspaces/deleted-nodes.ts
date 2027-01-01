import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  ApiErrorCode,
  apiErrorOutputSchema,
  deletedNodeBatchInputSchema,
  deletedNodeBatchResultSchema,
  deletedNodeInputSchema,
  deletedNodeListInputSchema,
  deletedNodeListSchema,
  deletedNodeSchema,
} from '@colanode/core';
import { doEach, NOT_IN_TRASH } from '@colanode/server/lib/deleted-node-batch';
import {
  listDeletedNodes,
  readDeletedNode,
} from '@colanode/server/lib/deleted-node-list';
import {
  deleteForever,
  restoreDeletedNode,
} from '@colanode/server/lib/deleted-node-restore';
import { NotionRepairError } from '@colanode/server/lib/notion-repair-context';

const config = { deferWorkspaceGroupRoles: true };
const params = z.object({ workspaceId: z.string() });
const errors = {
  401: apiErrorOutputSchema,
  403: apiErrorOutputSchema,
  409: apiErrorOutputSchema,
};

export const deletedNodeRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addHook('onRequest', (_request, reply, next) => {
    reply.header('Cache-Control', 'private, no-store');
    next();
  });
  instance.setErrorHandler((error, _request, reply) => {
    if (!(error instanceof NotionRepairError)) throw error;
    return reply.code(error.status).send({
      code:
        error.status === 403 ? ApiErrorCode.Forbidden : ApiErrorCode.BadRequest,
      message: error.status === 403 ? NOT_IN_TRASH : error.message,
    });
  });
  // A POST, as ids and names do not belong in the logs of what is in between.
  instance.post(
    '/list',
    {
      config,
      schema: {
        params,
        body: deletedNodeListInputSchema,
        response: { 200: deletedNodeListSchema, ...errors },
      },
    },
    ({ workspace, account, body }) =>
      listDeletedNodes(workspace.id, account, body)
  );
  instance.post(
    '/read',
    {
      config,
      schema: {
        params,
        body: deletedNodeInputSchema,
        response: { 200: deletedNodeSchema, ...errors },
      },
    },
    ({ workspace, account, body }) =>
      readDeletedNode(workspace.id, account, body.nodeId)
  );
  instance.post(
    '/restore',
    {
      config,
      schema: {
        params,
        body: deletedNodeBatchInputSchema,
        response: { 200: deletedNodeBatchResultSchema, ...errors },
      },
    },
    async ({ workspace, account, body }) => ({
      results: await doEach(body.nodeIds, (nodeId) =>
        restoreDeletedNode(workspace.id, account, nodeId)
      ),
    })
  );
  instance.post(
    '/delete-forever',
    {
      config,
      schema: {
        params,
        body: deletedNodeBatchInputSchema,
        response: { 200: deletedNodeBatchResultSchema, ...errors },
      },
    },
    async ({ workspace, account, body }) => ({
      results: await doEach(body.nodeIds, async (nodeId) => {
        await deleteForever(workspace.id, account, nodeId);
        return { status: 'deleted', movedTo: null };
      }),
    })
  );
  done();
};
