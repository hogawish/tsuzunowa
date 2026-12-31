import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  ApiErrorCode,
  apiErrorOutputSchema,
  bodySnapshotsInputSchema,
  bodySnapshotsOutputSchema,
} from '@colanode/core';
import {
  readBodyPresence,
  readBodySnapshot,
  readBodySnapshots,
} from '@colanode/server/lib/body-reads';
import {
  searchBodies,
  searchCursorPattern,
} from '@colanode/server/lib/body-search';
import { searchSource } from '@colanode/server/lib/source-search';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,30}$/);
const workspaceParams = z.object({ workspaceId: id });

export const bodyRoutes: FastifyPluginCallbackZod = (instance, _, done) => {
  instance.addHook('onRequest', (_request, reply, next) => {
    reply.header('Cache-Control', 'private, no-store');
    next();
  });

  instance.setErrorHandler((error, _request, reply) => {
    const code =
      error && typeof error === 'object' && 'code' in error
        ? error.code
        : undefined;
    if (code === '57014') {
      return reply.code(503).send({
        code: ApiErrorCode.Unknown,
        message: 'The body request timed out. Please try again.',
      });
    }
    if (code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      return reply.code(413).send({
        code: ApiErrorCode.ValidationError,
        message: 'The search request exceeds the size limit.',
      });
    }
    if (code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
      return reply.code(415).send({
        code: ApiErrorCode.ValidationError,
        message: 'Send the search request as JSON.',
      });
    }
    if (
      code === 'FST_ERR_CTP_INVALID_JSON_BODY' ||
      code === 'FST_ERR_CTP_EMPTY_JSON_BODY'
    ) {
      return reply.code(400).send({
        code: ApiErrorCode.ValidationError,
        message: 'The search request must contain valid JSON.',
      });
    }
    throw error;
  });

  instance.get(
    '/:documentId/presence',
    {
      config: { deferWorkspaceGroupRoles: true },
      schema: {
        params: workspaceParams.extend({ documentId: id }),
        response: {
          200: z.object({ revision: z.string().nullable() }),
          404: apiErrorOutputSchema,
        },
      },
    },
    async (request, reply) => {
      const presence = await readBodyPresence(
        request.workspace,
        request.params.documentId
      );
      if (!presence) {
        return reply.code(404).send({
          code: ApiErrorCode.NotFound,
          message: 'Document is unavailable.',
        });
      }
      return presence;
    }
  );

  instance.get(
    '/:documentId/snapshot',
    {
      schema: {
        params: workspaceParams.extend({ documentId: id }),
        querystring: z.object({ view: z.literal('content').optional() }),
      },
    },
    async (request, reply) => {
      const snapshot = await readBodySnapshot(
        request.workspace,
        request.params.documentId,
        request.query.view === 'content'
      );
      if (snapshot === null) {
        return reply.code(404).send({
          code: ApiErrorCode.NotFound,
          message: 'Document is unavailable.',
        });
      }
      if (snapshot === 'too-large') {
        return reply.code(413).send({
          code: ApiErrorCode.ValidationError,
          message: 'Document exceeds the snapshot size limit.',
        });
      }
      if (snapshot === 'unavailable') {
        return reply.code(409).send({
          code: ApiErrorCode.Unknown,
          message: 'Document state is unavailable.',
        });
      }
      return snapshot;
    }
  );

  instance.post(
    '/snapshots',
    {
      schema: {
        params: workspaceParams,
        body: bodySnapshotsInputSchema,
        response: { 200: bodySnapshotsOutputSchema },
      },
    },
    async (request) => ({
      snapshots: await readBodySnapshots(request.workspace, request.body.ids),
    })
  );

  instance.post(
    '/search',
    {
      bodyLimit: 2048,
      schema: {
        params: workspaceParams,
        body: z.object({
          q: z
            .string()
            .trim()
            .max(120)
            .refine(
              (value) =>
                value.length >= 1 &&
                value.isWellFormed() &&
                !value.includes('\0')
            ),
          cursor: z.string().regex(searchCursorPattern).optional(),
          limit: z.number().int().min(1).max(25).default(20),
          // Apps from before databases were found reject a result of that
          // kind, and lose the whole page with it.
          databases: z.boolean().default(false),
          archived: z.boolean().default(false),
        }),
      },
    },
    async (request, reply) => {
      const page = await searchBodies(
        request.workspace,
        request.account.deviceId,
        request.body
      );
      if (page === 'invalid-cursor') {
        return reply.code(400).send({
          code: ApiErrorCode.ValidationError,
          message:
            'The cursor is invalid for this search. Start a fresh search.',
        });
      }
      if (page === 'unavailable') {
        return reply.code(503).send({
          code: ApiErrorCode.Unknown,
          message: 'The body search index is unavailable.',
        });
      }
      return page;
    }
  );

  instance.post(
    '/source-search',
    {
      bodyLimit: 4096,
      schema: {
        params: workspaceParams,
        body: z.object({
          url: z.string().max(2048),
          after: z
            .string()
            .regex(/^[a-z0-9]{28}$/)
            .optional(),
        }),
      },
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const result = await searchSource(request.workspace, request.body);
      if (!result)
        return reply.code(400).send({
          code: ApiErrorCode.ValidationError,
          message: 'Enter a valid Notion page or database URL.',
        });
      return result;
    }
  );
  done();
};
