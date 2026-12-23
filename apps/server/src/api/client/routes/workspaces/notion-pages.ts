import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  ApiErrorCode,
  migrationId,
  type NotionPageTransferRequest,
} from '@colanode/core';
import { runNotionPageTransfer } from '@colanode/server/lib/notion-page-transfer';
import { NotionRepairError } from '@colanode/server/lib/notion-repair-context';

const confirm = z.literal(true),
  direction = z.enum(['pull', 'push']);
const body = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('close-pending'),
    input: z.object({ operationId: migrationId, confirmUnverified: confirm }),
  }),
  z.object({ action: z.literal('state') }),
  z.object({ action: z.literal('compare') }),
  z.object({
    action: z.literal('link'),
    input: z.object({
      connectionId: migrationId,
      source: z.string().trim().min(1).max(2000),
      confirm,
    }),
  }),
  z.object({
    action: z.literal('approve-push'),
    input: z.object({
      comparisonId: migrationId,
      token: z.string().min(1).max(1000),
      confirmSourceWrite: confirm,
    }),
  }),
  z.object({
    action: z.literal('preview'),
    input: z.object({
      comparisonId: migrationId,
      direction,
      sourceOutlineId: z.string().min(1).max(64),
      targetOutlineId: z.string().min(1).max(64).optional(),
      placement: z.enum(['replace', 'before', 'after', 'end']),
      editedText: z.string().max(20000).optional(),
      pushApprovalId: migrationId.optional(),
    }),
  }),
  z.object({
    action: z.literal('apply'),
    input: z.object({
      previewId: migrationId,
      confirm,
      acknowledgeDifferences: z.boolean(),
      acknowledgeExternalRace: z.boolean(),
    }),
  }),
  z.object({
    action: z.literal('operation'),
    input: z.object({ operationId: migrationId }),
  }),
  z.object({
    action: z.literal('reconcile'),
    input: z.object({
      operationId: migrationId,
      confirmObserved: z.boolean().optional(),
    }),
  }),
]);
export const notionPageRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.post(
    '/:pageId',
    {
      config: { deferWorkspaceGroupRoles: true },
      bodyLimit: 100000,
      schema: {
        params: z.object({ workspaceId: migrationId, pageId: migrationId }),
        body,
      },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      try {
        return await runNotionPageTransfer(
          request.workspace.id,
          request.params.pageId,
          request.account,
          request.body as NotionPageTransferRequest
        );
      } catch (error) {
        if (error instanceof NotionRepairError)
          return reply.code(error.status).send({
            code:
              error.status === 403
                ? ApiErrorCode.Forbidden
                : ApiErrorCode.BadRequest,
            message: error.message,
          });
        return reply.code(409).send({
          code: ApiErrorCode.BadRequest,
          message:
            'Page comparison is unavailable. Check the connection and retry the comparison.',
        });
      }
    }
  );
  done();
};
