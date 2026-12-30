import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';
import {
  AccountStatus,
  canSeeEmailAddresses,
  generateId,
  hideContactDetails,
  IdType,
  UserStatus,
  type WorkspaceRole,
} from '@colanode/core';
import {
  withManagementKey,
  canManageMembershipSpace,
  canReactivateMembership,
} from '@colanode/server/lib/agent-management';
import { accountStatusBeforeSuspension } from '@colanode/server/lib/account-suspension';
import { agentId, recordAgentEvent } from '@colanode/server/lib/agent-keys';
import { allowsWorkspaceInvitations } from '@colanode/server/lib/creation-policy';
import { getOrCreateInvitationAccount } from '@colanode/server/lib/workspace-invitations';
import { eventBus } from '@colanode/server/lib/event-bus';
import {
  clearMemberAccessAsManager,
  publishClearedAccess,
} from '@colanode/server/lib/member-access';
import { jobService } from '@colanode/server/services/job-service';
import { isDeviceApiRateLimited } from '@colanode/server/lib/rate-limits';

const workspace = z.object({ workspaceId: agentId });
const member = workspace.extend({ userId: agentId });
const denied = { message: 'Membership delegation or invitation unavailable.' };
const inviteRole = z.enum(['collaborator', 'guest']);

export const agentInvitationRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (await isDeviceApiRateLimited('agent-ip:' + request.ip))
      return reply.code(429).send({ message: 'Too many Agent API requests.' });
  });
  instance.get(
    '/workspaces/:workspaceId/invitations',
    { schema: { params: workspace } },
    async (request, reply) => {
      const result = await withManagementKey(
        request.headers.authorization,
        request.params.workspaceId,
        async (tx, manager) => {
          const users = await tx
            .selectFrom('users')
            .innerJoin('accounts', 'accounts.id', 'users.account_id')
            .select([
              'users.id',
              'users.name',
              'users.email',
              'users.role',
              'users.status',
              accountStatusBeforeSuspension.as('accountStatus'),
            ])
            .where('users.workspace_id', '=', request.params.workspaceId)
            .orderBy('users.id')
            .execute();
          // The delegation can be held by a guest.
          const self = users.find(({ id }) => id === manager.membershipUserId);
          return canSeeEmailAddresses(self?.role as WorkspaceRole | undefined)
            ? users
            : users.map((user) =>
                user === self ? user : hideContactDetails(user)
              );
        },
        'membership'
      );
      return result ?? reply.code(403).send(denied);
    }
  );
  instance.get(
    '/workspaces/:workspaceId/spaces',
    { schema: { params: workspace } },
    async (request, reply) => {
      const result = await withManagementKey(
        request.headers.authorization,
        request.params.workspaceId,
        async (tx, manager) => {
          const rows = await tx
            .selectFrom('nodes')
            .select(['id', 'attributes'])
            .where('workspace_id', '=', request.params.workspaceId)
            .where('type', '=', 'space')
            .where('parent_id', 'is', null)
            .orderBy('id')
            .execute();
          return rows.flatMap((row) =>
            row.attributes.type === 'space' &&
            canManageMembershipSpace(manager, row.id, row.attributes)
              ? [
                  {
                    id: row.id,
                    name: row.attributes.name,
                    visibility: row.attributes.visibility,
                    collaborators: row.attributes.collaborators,
                  },
                ]
              : []
          );
        },
        'membership'
      );
      return result ?? reply.code(403).send(denied);
    }
  );
  instance.post(
    '/workspaces/:workspaceId/invitations',
    {
      schema: {
        params: workspace,
        body: z.object({ email: z.email(), role: inviteRole }),
      },
    },
    async (request, reply) => {
      const workspaceId = request.params.workspaceId;
      const result = await withManagementKey(
        request.headers.authorization,
        workspaceId,
        async (tx, manager) => {
          const scope = await tx
            .selectFrom('workspaces')
            .select('kind')
            .where('id', '=', workspaceId)
            .forShare()
            .executeTakeFirst();
          if (!scope || !allowsWorkspaceInvitations(scope.kind)) return null;
          const account = await getOrCreateInvitationAccount(
            request.body.email.toLowerCase(),
            tx
          );
          if (!account || account.id === manager.account_id) return null;
          const current = await tx
            .selectFrom('accounts')
            .selectAll()
            .where('id', '=', account.id)
            .forUpdate()
            .executeTakeFirstOrThrow();
          const existing = await tx
            .selectFrom('users')
            .selectAll()
            .where('account_id', '=', current.id)
            .where('workspace_id', '=', workspaceId)
            .forUpdate()
            .executeTakeFirst();
          if (existing?.role === 'owner' || existing?.role === 'admin')
            return null;
          if (
            existing &&
            existing.status === UserStatus.Active &&
            existing.role !== 'none'
          )
            return {
              member: existing,
              created: false,
              changed: false,
              cleared: [],
            };
          if (current.status === AccountStatus.Suspended) return null;
          if (
            existing &&
            !(await canReactivateMembership(
              tx,
              manager,
              workspaceId,
              existing.id
            ))
          )
            return null;
          const cleared = existing
            ? await clearMemberAccessAsManager(
                tx,
                { workspaceId, userId: existing.id },
                manager.account_id
              )
            : [];
          const saved = existing
            ? await tx
                .updateTable('users')
                .where('id', '=', existing.id)
                .set({
                  role: request.body.role,
                  status: UserStatus.Active,
                  updated_at: new Date(),
                  updated_by: manager.account_id,
                })
                .returningAll()
                .executeTakeFirstOrThrow()
            : await tx
                .insertInto('users')
                .values({
                  id: generateId(IdType.User),
                  account_id: account.id,
                  workspace_id: workspaceId,
                  role: request.body.role,
                  name: current.name,
                  email: current.email,
                  avatar: current.avatar,
                  created_at: new Date(),
                  created_by: manager.account_id,
                  status: UserStatus.Active,
                  max_file_size: '0',
                  storage_limit: '0',
                })
                .returningAll()
                .executeTakeFirstOrThrow();
          await recordAgentEvent(
            tx,
            manager.id,
            workspaceId,
            manager.account_id,
            existing ? 'invite.restore' : 'invite.create'
          );
          return { member: saved, created: !existing, changed: true, cleared };
        },
        'membership'
      );
      if (!result) return reply.code(403).send(denied);
      const user = result.member;
      publishClearedAccess(result.cleared);
      if (result.changed) {
        const event = {
          userId: user.id,
          workspaceId,
          accountId: user.account_id,
        };
        if (result.created)
          eventBus.publish({ type: 'user.created', ...event });
        else eventBus.publish({ type: 'user.updated', ...event });
        await jobService.addJob({
          type: 'email.workspace.invitation.send',
          userId: user.id,
        });
      }
      return reply.code(result.created ? 201 : 200).send({
        id: user.id,
        accountId: user.account_id,
        role: user.role,
        status: user.status,
      });
    }
  );
  instance.post(
    '/workspaces/:workspaceId/invitations/:userId/resend',
    { schema: { params: member } },
    async (request, reply) => {
      const { workspaceId, userId } = request.params;
      const result = await withManagementKey(
        request.headers.authorization,
        workspaceId,
        async (tx, manager) => {
          const target = await tx
            .selectFrom('users')
            .innerJoin('accounts', 'accounts.id', 'users.account_id')
            .innerJoin('workspaces', 'workspaces.id', 'users.workspace_id')
            .select([
              'users.id',
              'users.account_id',
              'users.role',
              'users.status',
              'accounts.status as accountStatus',
              'workspaces.kind',
            ])
            .where('users.id', '=', userId)
            .where('users.workspace_id', '=', workspaceId)
            .forShare()
            .executeTakeFirst();
          if (
            !target ||
            target.account_id === manager.account_id ||
            target.status !== UserStatus.Active ||
            target.role === 'none' ||
            target.role === 'owner' ||
            target.accountStatus === AccountStatus.Active ||
            target.accountStatus === AccountStatus.Suspended ||
            !allowsWorkspaceInvitations(target.kind)
          )
            return null;
          await recordAgentEvent(
            tx,
            manager.id,
            workspaceId,
            manager.account_id,
            'invite.resend'
          );
          return target.id;
        },
        'membership'
      );
      if (!result) return reply.code(403).send(denied);
      await jobService.addJob({
        type: 'email.workspace.invitation.send',
        userId: result,
      });
      return reply.code(204).send();
    }
  );
  instance.delete(
    '/workspaces/:workspaceId/invitations/:userId',
    { schema: { params: member } },
    async (request, reply) => {
      const { workspaceId, userId } = request.params;
      const result = await withManagementKey(
        request.headers.authorization,
        workspaceId,
        async (tx, manager) => {
          const target = await tx
            .selectFrom('users')
            .innerJoin('accounts', 'accounts.id', 'users.account_id')
            .select([
              'users.id',
              'users.account_id',
              'users.role',
              accountStatusBeforeSuspension.as('accountStatus'),
            ])
            .where('users.id', '=', userId)
            .where('users.workspace_id', '=', workspaceId)
            .forUpdate('users')
            .forShare('accounts')
            .executeTakeFirst();
          if (
            !target ||
            target.account_id === manager.account_id ||
            target.role === 'owner' ||
            target.role === 'admin' ||
            target.accountStatus === AccountStatus.Active
          )
            return null;
          if (target.role !== 'none') {
            await tx
              .updateTable('users')
              .where('id', '=', target.id)
              .set({
                role: 'none',
                status: UserStatus.Removed,
                updated_at: new Date(),
                updated_by: manager.account_id,
              })
              .execute();
            await recordAgentEvent(
              tx,
              manager.id,
              workspaceId,
              manager.account_id,
              'invite.cancel'
            );
          }
          return target;
        },
        'membership'
      );
      if (!result) return reply.code(403).send(denied);
      eventBus.publish({
        type: 'user.updated',
        userId,
        workspaceId,
        accountId: result.account_id,
      });
      return reply.code(204).send();
    }
  );
  done();
};
