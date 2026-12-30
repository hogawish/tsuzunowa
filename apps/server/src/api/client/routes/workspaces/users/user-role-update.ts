import { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  ApiErrorCode,
  UserStatus,
  userRoleUpdateInputSchema,
  apiErrorOutputSchema,
  userOutputSchema,
  WorkspaceStatus,
  findWorkspaceRoleChangeDenial,
  hasWorkspaceRole,
  type WorkspaceRoleDenial,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { isRaisedWhileSuspended } from '@colanode/server/lib/account-suspension';
import { allowsWorkspaceInvitations } from '@colanode/server/lib/creation-policy';
import { eventBus } from '@colanode/server/lib/event-bus';
import {
  clearMemberAccess,
  publishClearedAccess,
  readPreviousAccess,
} from '@colanode/server/lib/member-access';

const denialMessages: Record<WorkspaceRoleDenial, string> = {
  'not-manager': 'Only owners and admins can change roles in this workspace.',
  self: 'You cannot change your own role. Ask an owner to change it.',
  'owner-required':
    'Only an owner can choose owners and admins or change their roles.',
  'personal-workspace': 'A personal workspace can only have one owner.',
};

export const userRoleUpdateRoute: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.get(
    '/:userId/previous-access',
    { schema: { params: z.object({ userId: z.string() }) } },
    async (request, reply) => {
      const workspace = request.workspace;
      if (!hasWorkspaceRole(workspace.user.role, 'admin'))
        return reply.code(403).send({
          code: ApiErrorCode.UserUpdateNoAccess,
          message: denialMessages['not-manager'],
        });
      return readPreviousAccess(database, {
        workspaceId: workspace.id,
        userId: request.params.userId,
      });
    }
  );

  instance.route({
    method: 'PATCH',
    url: '/:userId/role',
    schema: {
      params: z.object({
        userId: z.string(),
      }),
      body: userRoleUpdateInputSchema,
      response: {
        200: userOutputSchema,
        400: apiErrorOutputSchema,
        403: apiErrorOutputSchema,
        404: apiErrorOutputSchema,
      },
    },
    handler: async (request, reply) => {
      const userId = request.params.userId;
      const input = request.body;
      const workspace = request.workspace;

      if (workspace.status === WorkspaceStatus.Readonly) {
        return reply.code(403).send({
          code: ApiErrorCode.WorkspaceReadonly,
          message: 'Workspace is readonly and you cannot update user roles.',
        });
      }

      const appliesInvitationPolicy =
        input.role !== 'none' && !allowsWorkspaceInvitations(workspace.kind);

      const result = await database.transaction().execute(async (tx) => {
        // Both rows stay locked until the change is stored, and always in the
        // same order. The person making the change therefore still has their
        // role when it takes effect. As nobody changes their own role, and
        // only an owner changes an owner, that owner remains: two owners who
        // demote each other at once cannot leave the workspace without one.
        const users = await tx
          .selectFrom('users')
          .selectAll()
          .where('id', 'in', [workspace.user.id, userId])
          .where('workspace_id', '=', workspace.id)
          .orderBy('id')
          .forUpdate()
          .execute();
        const actor = users.find((user) => user.id === workspace.user.id);
        const target = users.find((user) => user.id === userId);
        const actorRole =
          actor?.status === UserStatus.Active ? actor.role : 'none';

        if (!hasWorkspaceRole(actorRole, 'admin')) {
          return { denial: 'not-manager' } as const;
        }
        if (!target) return { denial: 'not-found' } as const;

        const denial = findWorkspaceRoleChangeDenial({
          actor: { userId: workspace.user.id, role: actorRole },
          target: { userId: target.id, role: target.role },
          role: input.role,
          kind: workspace.kind,
        });
        if (denial) return { denial } as const;
        if (await isRaisedWhileSuspended(tx, target, input.role))
          return { denial: 'unavailable' } as const;

        // A role change may retain an active member, but must not reactivate a
        // removed membership.
        const returns =
          input.role !== 'none' &&
          (target.status !== UserStatus.Active || target.role === 'none');
        if (appliesInvitationPolicy && returns) {
          return { denial: 'invitations-disabled' } as const;
        }
        const cleared =
          returns && !input.restoreAccess
            ? await clearMemberAccess(tx, {
                workspaceId: workspace.id,
                userId: target.id,
                actorUserId: workspace.user.id,
              })
            : [];

        const updatedUser = await tx
          .updateTable('users')
          .returningAll()
          .set({
            role: input.role,
            status:
              input.role === 'none' ? UserStatus.Removed : UserStatus.Active,
            updated_at: new Date(),
            updated_by: request.account.id,
          })
          .where('id', '=', target.id)
          .executeTakeFirstOrThrow();
        return { updatedUser, cleared } as const;
      });

      if (result.denial === 'not-found') {
        return reply.code(404).send({
          code: ApiErrorCode.UserNotFound,
          message: 'User not found.',
        });
      }
      if (result.denial === 'invitations-disabled') {
        return reply.code(403).send({
          code: ApiErrorCode.UserInviteNoAccess,
          message: 'This server disables invitations to personal workspaces.',
        });
      }
      if (result.denial === 'unavailable') {
        return reply.code(403).send({
          code: ApiErrorCode.UserUpdateNoAccess,
          message: 'This person cannot be given this role.',
        });
      }
      if (result.denial) {
        return reply.code(403).send({
          code: ApiErrorCode.UserUpdateNoAccess,
          message: denialMessages[result.denial],
        });
      }
      const { updatedUser } = result;
      publishClearedAccess(result.cleared);

      eventBus.publish({
        type: 'user.updated',
        userId: updatedUser.id,
        accountId: updatedUser.account_id,
        workspaceId: updatedUser.workspace_id,
      });

      return {
        id: updatedUser.id,
        email: updatedUser.email,
        name: updatedUser.name,
        avatar: updatedUser.avatar,
        role: updatedUser.role,
        customName: updatedUser.custom_name,
        customAvatar: updatedUser.custom_avatar,
        createdAt: updatedUser.created_at.toISOString(),
        updatedAt: updatedUser.updated_at?.toISOString() ?? null,
        revision: updatedUser.revision,
        status: updatedUser.status,
      };
    },
  });

  done();
};
