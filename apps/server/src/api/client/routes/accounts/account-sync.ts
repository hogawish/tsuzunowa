import { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';

import {
  AccountSyncOutput,
  WorkspaceOutput,
  WorkspaceRole,
  ApiErrorCode,
  UserStatus,
  WorkspaceStatus,
  accountSyncOutputSchema,
  apiErrorOutputSchema,
  canSeeEmailAddresses,
  hideEmailAddresses,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { getPageRoles, readUserGrants } from '@colanode/server/lib/groups';
import { readServerInstanceId } from '@colanode/server/lib/server-instance';

export const accountSyncRoute: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  // This endpoint doesn't expect a body, so we remove all content type parsers
  // to prevent Fastify from throwing FST_ERR_CTP_EMPTY_JSON_BODY when browsers
  // send Content-Type: application/json with an empty body
  instance.removeAllContentTypeParsers();
  instance.addContentTypeParser('*', (_req, _payload, done) => {
    done(null, undefined);
  });

  instance.route({
    method: 'POST',
    url: '/sync',
    schema: {
      response: {
        200: accountSyncOutputSchema,
        400: apiErrorOutputSchema,
        404: apiErrorOutputSchema,
        401: apiErrorOutputSchema,
      },
    },
    handler: async (request, reply) => {
      const account = await database
        .selectFrom('accounts')
        .where('id', '=', request.account.id)
        .selectAll()
        .executeTakeFirst();

      if (!account) {
        return reply.code(404).send({
          code: ApiErrorCode.AccountNotFound,
          message: 'Account not found. Check your token.',
        });
      }

      const device = await database
        .updateTable('devices')
        .returningAll()
        .set({
          synced_at: new Date(),
          ip: request.client.ip,
          platform: request.client.platform,
          version: request.client.version,
        })
        .where('id', '=', request.account.deviceId)
        .executeTakeFirst();

      if (!device) {
        return reply.code(401).send({
          code: ApiErrorCode.SessionExpired,
          message: 'Your session expired. Sign in again.',
        });
      }

      const workspaceOutputs: WorkspaceOutput[] = [];
      const moving: string[] = [];
      const users = await database
        .selectFrom('users')
        .leftJoin('accounts as inviters', (join) =>
          join
            .onRef('inviters.id', '=', 'users.created_by')
            .onRef('inviters.id', '!=', 'users.account_id')
        )
        .where('users.account_id', '=', account.id)
        .where('users.status', '=', UserStatus.Active)
        .where('users.role', '!=', 'none')
        .selectAll('users')
        .select('inviters.name as invited_by')
        .execute();

      if (users.length > 0) {
        const workspaceIds = users.map((u) => u.workspace_id);
        const workspaces = await database
          .selectFrom('workspaces')
          .where('id', 'in', workspaceIds)
          .selectAll()
          .execute();

        for (const user of users) {
          const workspace = workspaces.find((w) => w.id === user.workspace_id);

          if (!workspace) {
            continue;
          }
          // Only the device it is moved from has a use for it now.
          if (workspace.status === WorkspaceStatus.Moving) {
            moving.push(user.id);
            continue;
          }

          const pageRoles = getPageRoles(
            (await readUserGrants(workspace.id, user.id)).pages
          );
          workspaceOutputs.push({
            id: workspace.id,
            kind: workspace.kind ?? undefined,
            name: workspace.name,
            avatar: workspace.avatar,
            description: workspace.description,
            status: workspace.status,
            user: {
              id: user.id,
              accountId: user.account_id,
              role: user.role as WorkspaceRole,
              ...(Object.keys(pageRoles).length > 0 && { pageRoles }),
              invitedBy:
                user.invited_by &&
                !canSeeEmailAddresses(user.role as WorkspaceRole)
                  ? hideEmailAddresses(user.invited_by)
                  : (user.invited_by ?? undefined),
            },
          });
        }
      }

      const output: AccountSyncOutput = {
        account: {
          id: account.id,
          name: account.name,
          email: account.email,
          avatar: account.avatar,
        },
        workspaces: workspaceOutputs,
        ...(moving.length > 0 && { moving }),
        serverInstanceId: await readServerInstanceId(),
      };

      return output;
    },
  });

  done();
};
