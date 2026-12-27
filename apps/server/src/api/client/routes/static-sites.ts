import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import { ApiErrorCode } from '@colanode/core';
import { canEnterWorkspace } from '@colanode/server/api/client/plugins/workspace-auth';
import { database } from '@colanode/server/data/database';
import {
  openSite,
  SiteBusyError,
  takeSiteTicket,
} from '@colanode/server/lib/static-site/download';
import { SiteUnavailableError } from '@colanode/server/lib/static-site/read-site';

const toDownloadName = (title: string) =>
  [...title.replace(/[<>:"/\\|?*\p{Cc}]/gu, '_')]
    .slice(0, 80)
    .join('')
    .replace(/[. ]+$/, '') || 'page';

/**
 * The download a browser runs by itself. The ticket in the address stands for
 * the person, whose access is looked up again here.
 */
export const staticSiteRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.get(
    '/:ticket',
    {
      // A HEAD request would use up the ticket.
      exposeHeadRoute: false,
      schema: { params: z.object({ ticket: z.string().max(100) }) },
    },
    async (request, reply) => {
      reply
        .header('Cache-Control', 'private, no-store')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Referrer-Policy', 'no-referrer');
      const unavailable = () =>
        reply.code(404).send({
          code: ApiErrorCode.NotFound,
          message: 'This download is unavailable. Please export again.',
        });
      const site = await takeSiteTicket(request.params.ticket);
      if (!site) return unavailable();
      const member = await database
        .selectFrom('users')
        .innerJoin('workspaces', 'workspaces.id', 'users.workspace_id')
        .select([
          'workspaces.status as status',
          'users.role as user_role',
          'users.status as user_status',
        ])
        .where('users.id', '=', site.userId)
        .where('workspaces.id', '=', site.workspaceId)
        .executeTakeFirst();
      if (!member || !canEnterWorkspace(member)) return unavailable();
      const gone = new AbortController();
      reply.raw.on('close', () => gone.abort());
      try {
        const { stream, name } = await openSite(site, gone.signal);
        const file = `${toDownloadName(name)}.zip`;
        return await reply
          .header('Content-Type', 'application/zip')
          .header(
            'Content-Disposition',
            `attachment; filename="page.zip"; filename*=UTF-8''${encodeURIComponent(
              file
            ).replace(
              /['()*]/g,
              (char) => `%${char.charCodeAt(0).toString(16)}`
            )}`
          )
          .send(stream);
      } catch (error) {
        if (error instanceof SiteUnavailableError) return unavailable();
        if (error instanceof SiteBusyError)
          return reply.code(429).send({
            code: ApiErrorCode.TooManyRequests,
            message: error.message,
          });
        throw error;
      }
    }
  );

  done();
};
