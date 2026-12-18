import { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  AccountStatus,
  ApiErrorCode,
  apiErrorOutputSchema,
  generateId,
  IdType,
  usersCreateInputSchema,
  UsersCreateOutput,
  usersCreateOutputSchema,
  UserStatus,
  WorkspaceStatus,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { SelectAccount } from '@colanode/server/data/schema';
import { allowsWorkspaceInvitations } from '@colanode/server/lib/creation-policy';
import { eventBus } from '@colanode/server/lib/event-bus';
import { getNameFromEmail } from '@colanode/server/lib/utils';
import { jobService } from '@colanode/server/services/job-service';

export const usersCreateRoute: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.route({
    method: 'POST',
    url: '/',
    schema: {
      params: z.object({
        workspaceId: z.string(),
      }),
      body: usersCreateInputSchema,
      response: {
        200: usersCreateOutputSchema,
        400: apiErrorOutputSchema,
        403: apiErrorOutputSchema,
        404: apiErrorOutputSchema,
      },
    },
    handler: async (request, reply) => {
      const workspaceId = request.params.workspaceId;
      const input = request.body;
      const workspace = request.workspace;

      if (workspace.status === WorkspaceStatus.Readonly) {
        return reply.code(403).send({
          code: ApiErrorCode.WorkspaceReadonly,
          message: 'Workspace is readonly and you cannot invite users.',
        });
      }

      if (!input.users || input.users.length === 0) {
        return reply.code(400).send({
          code: ApiErrorCode.UserEmailRequired,
          message: 'User email is required.',
        });
      }

      if (workspace.user.role !== 'owner' && workspace.user.role !== 'admin') {
        return reply.code(403).send({
          code: ApiErrorCode.UserInviteNoAccess,
          message: 'You do not have access to invite users to this workspace.',
        });
      }

      if (!allowsWorkspaceInvitations(workspace.kind)) {
        return reply.code(403).send({
          code: ApiErrorCode.UserInviteNoAccess,
          message: 'This server disables invitations to personal workspaces.',
        });
      }

      const output: UsersCreateOutput = {
        users: [],
        errors: [],
      };

      for (const user of input.users) {
        const account = await getOrCreateAccount(user.email.toLowerCase());
        if (!account) {
          output.errors.push({
            email: user.email,
            error: 'Account not found or could not be created.',
          });
          continue;
        }

        const { member: newUser, created } = await database.transaction().execute(
          async (tx) => {
            // Registration and profile updates lock this same account row.
            // Read its current name while inserting the membership.
            const current = await tx
              .selectFrom('accounts')
              .selectAll()
              .where('id', '=', account.id)
              .forUpdate()
              .executeTakeFirst();
            if (!current) return { member: undefined, created: false };
            const existing = await tx
              .selectFrom('users')
              .selectAll()
              .where('account_id', '=', current.id)
              .where('workspace_id', '=', workspaceId)
              .executeTakeFirst();
            if (existing) return { member: existing, created: false };
            const member = await tx
              .insertInto('users')
              .returningAll()
              .values({
                id: generateId(IdType.User),
                account_id: current.id,
                workspace_id: workspaceId,
                role: user.role,
                name: current.name,
                email: current.email,
                avatar: current.avatar,
                created_at: new Date(),
                created_by: request.account.id,
                status: UserStatus.Active,
                max_file_size: '0',
                storage_limit: '0',
              })
              .executeTakeFirst();
            return { member, created: !!member };
          }
        );

        if (!newUser) {
          output.errors.push({
            email: user.email,
            error: 'User could not be created.',
          });
          continue;
        }

        if (created) {
          eventBus.publish({
            type: 'user.created',
            accountId: account.id,
            userId: newUser.id,
            workspaceId: workspaceId,
          });

          await jobService.addJob({
            type: 'email.workspace.invitation.send',
            userId: newUser.id,
          });
        }

        output.users.push({
          id: newUser.id,
          email: newUser.email,
          name: newUser.name,
          avatar: newUser.avatar,
          role: newUser.role,
          customName: newUser.custom_name,
          customAvatar: newUser.custom_avatar,
          createdAt: newUser.created_at.toISOString(),
          updatedAt: newUser.updated_at?.toISOString() ?? null,
          revision: newUser.revision,
          status: newUser.status,
        });
      }

      return output;
    },
  });

  done();
};

const getOrCreateAccount = async (
  email: string
): Promise<SelectAccount | undefined> => {
  const account = await database
    .selectFrom('accounts')
    .selectAll()
    .where('email', '=', email)
    .executeTakeFirst();

  if (account) {
    return account;
  }

  const createdAccount = await database
    .insertInto('accounts')
    .returningAll()
    .values({
      id: generateId(IdType.Account),
      name: getNameFromEmail(email),
      email: email,
      avatar: null,
      attributes: null,
      password: null,
      status: AccountStatus.Pending,
      created_at: new Date(),
      updated_at: null,
    })
    .onConflict((oc) => oc.column('email').doNothing())
    .executeTakeFirst();

  return createdAccount ?? database
    .selectFrom('accounts')
    .selectAll()
    .where('email', '=', email)
    .executeTakeFirst();
};
