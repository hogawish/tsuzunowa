import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import { contentReviewActionSchema } from '@colanode/core';
import {
  changeContentReview,
  listContentReviews,
  ReviewError,
} from '@colanode/server/lib/content-review';

const params = z.object({ workspaceId: z.string(), nodeId: z.string() });
export const contentReviewsRoutes: FastifyPluginCallbackZod = (
  app,
  _,
  done
) => {
  app.get('/:nodeId', { schema: { params } }, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    try {
      return await listContentReviews(req.workspace, req.params.nodeId);
    } catch (e) {
      if (e instanceof ReviewError)
        return reply
          .code(e.status)
          .send({ code: 'review_unavailable', message: e.message });
      throw e;
    }
  });
  app.post(
    '/:nodeId',
    { schema: { params, body: contentReviewActionSchema } },
    async (req, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      try {
        return await changeContentReview(
          req.workspace,
          req.params.nodeId,
          req.body
        );
      } catch (e) {
        if (e instanceof ReviewError)
          return reply
            .code(e.status)
            .send({ code: 'review_unavailable', message: e.message });
        throw e;
      }
    }
  );
  done();
};
