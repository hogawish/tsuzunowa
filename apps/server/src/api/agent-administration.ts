import { randomUUID } from 'node:crypto';
import { sql, type Transaction } from 'kysely';

import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  AccountStatus,
  UserStatus,
  hasWorkspaceRole,
  spaceAttributesSchema,
  type SpaceAttributes,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { isRaisedWhileSuspended } from '@colanode/server/lib/account-suspension';
import {
  agentContext,
  agentId,
  agentScopes,
  keyMetadata,
  recordAgentEvent,
  validAgentScopes,
  activeMember,
  workspaceKeyMetadata,
  hasGlobalAgentAuthority,
  projectWorkspaceKeyMetadata,
  revokeWorkspaceAgentGrant,
} from '@colanode/server/lib/agent-keys';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import {
  managementMetadata,
  withManagementKey,
  canManageMembershipSpace,
  canReactivateMembership,
} from '@colanode/server/lib/agent-management';
import { guardAgentRequests } from '@colanode/server/lib/agent-requests';
import { readBackupStatus } from '@colanode/server/lib/backup-status';
import { allowsWorkspaceInvitations } from '@colanode/server/lib/creation-policy';
import { eventBus } from '@colanode/server/lib/event-bus';
import {
  clearMemberAccessAsManager,
  publishClearedAccess,
} from '@colanode/server/lib/member-access';
import {
  fetchNodeUpdates,
  persistNodeUpdate,
  publishNodeUpdate,
} from '@colanode/server/lib/nodes';

const workspace = z.object({ workspaceId: agentId });
const keyParams = workspace.extend({ keyId: z.uuid() });
const keyInput = z.object({
  name: z.string().trim().min(1).max(120),
  scopes: agentScopes,
  allowWorkspaceCreation: z.boolean().optional(),
  allowSpaceCreation: z.boolean().optional(),
  expiresAt: z.iso
    .datetime({ offset: true })
    .transform((value) => new Date(value))
    .refine((value) => value > new Date()),
});
const denied = { message: 'Management key or target unavailable.' };

async function hasOtherActiveSpaceAdmin(
  tx: Transaction<DatabaseSchema>,
  workspaceId: string,
  collaborators: SpaceAttributes['collaborators'],
  userId: string
) {
  const others = Object.entries(collaborators)
    .filter(([id, role]) => id !== userId && role === 'admin')
    .map(([id]) => id);
  if (!others.length) return false;
  return !!(await tx
    .selectFrom('users')
    .innerJoin('accounts', 'accounts.id', 'users.account_id')
    .select('users.id')
    .where('users.id', 'in', others)
    .where('users.workspace_id', '=', workspaceId)
    .where('users.status', '=', UserStatus.Active)
    .where('users.role', '!=', 'none')
    .where('accounts.status', '=', AccountStatus.Active)
    .forShare()
    .executeTakeFirst());
}

export const agentAdministrationRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  guardAgentRequests(instance);

  instance.get('/backup-status', async (request, reply) => {
    const allowed = await withManagementKey(
      request.headers.authorization,
      null,
      async () => true,
      'backup-status'
    );
    if (!allowed) return reply.code(403).send(denied);
    return (
      (await readBackupStatus()) ??
      reply
        .code(404)
        .send({ message: 'This server was not told about a backup.' })
    );
  });
  instance.get('/management-keys', async (request, reply) => {
    return (
      (await withManagementKey(request.headers.authorization, null, (tx) =>
        tx
          .selectFrom('agent_management_keys')
          .select(managementMetadata)
          .orderBy('created_at', 'desc')
          .execute()
      )) ?? reply.code(403).send(denied)
    );
  });
  instance.delete(
    '/management-keys/:keyId',
    { schema: { params: z.object({ keyId: z.uuid() }) } },
    async (request, reply) => {
      const result = await withManagementKey(
        request.headers.authorization,
        null,
        async (tx, manager) => {
          const key = await tx
            .selectFrom('agent_management_keys')
            .select(['workspace_id', 'revoked_at'])
            .where('id', '=', request.params.keyId)
            .forUpdate()
            .executeTakeFirst();
          if (!key) return false;
          if (!key.revoked_at) {
            await tx
              .updateTable('agent_management_keys')
              .set({ revoked_at: new Date() })
              .where('id', '=', request.params.keyId)
              .execute();
            await recordAgentEvent(
              tx,
              request.params.keyId,
              key.workspace_id,
              manager.account_id,
              'management.revoked'
            );
          }
          return true;
        }
      );
      return reply.code(result ? 204 : 403).send(result ? undefined : denied);
    }
  );

  instance.get('/workspaces', async (request, reply) => {
    const result = await withManagementKey(
      request.headers.authorization,
      null,
      async (tx) =>
        tx
          .selectFrom('workspaces')
          .select(['id', 'name', 'status'])
          .orderBy('id')
          .execute()
    );
    return result ?? reply.code(403).send(denied);
  });

  instance.get(
    '/workspaces/:workspaceId/users',
    { schema: { params: workspace } },
    async (request, reply) => {
      const result = await withManagementKey(
        request.headers.authorization,
        request.params.workspaceId,
        async (tx) =>
          tx
            .selectFrom('users')
            .select(['id', 'account_id', 'name', 'role', 'status'])
            .where('workspace_id', '=', request.params.workspaceId)
            .orderBy('id')
            .execute()
      );
      return result ?? reply.code(403).send(denied);
    }
  );

  instance.get(
    '/workspaces/:workspaceId/keys',
    { schema: { params: workspace } },
    async (request, reply) => {
      const result = await withManagementKey(
        request.headers.authorization,
        request.params.workspaceId,
        (tx) => workspaceKeyMetadata(tx, request.params.workspaceId)
      );
      return result ?? reply.code(403).send(denied);
    }
  );

  instance.post(
    '/workspaces/:workspaceId/keys',
    {
      schema: {
        params: workspace,
        body: keyInput.extend({ accountId: agentId }),
      },
    },
    async (request, reply) => {
      const workspaceId = request.params.workspaceId;
      const {
        accountId,
        name,
        scopes,
        expiresAt,
        allowWorkspaceCreation,
        allowSpaceCreation,
      } = request.body;
      const result = await withManagementKey(
        request.headers.authorization,
        workspaceId,
        async (tx, manager) => {
          if (allowWorkspaceCreation && manager.workspace_id !== null)
            return null;
          const target = await agentContext(tx, accountId, workspaceId);
          if (!target || !(await validAgentScopes(tx, target, scopes)))
            return null;
          const key = await tx
            .insertInto('agent_keys')
            .values({
              id: randomUUID(),
              workspace_id: workspaceId,
              membership_version: target.membershipVersion,
              account_id: accountId,
              name,
              scopes: JSON.stringify(scopes),
              allow_workspace_creation: allowWorkspaceCreation ?? false,
              allow_space_creation: allowSpaceCreation ?? false,
              secret_hash: null,
              claimed_at: null,
              created_at: new Date(),
              expires_at: expiresAt,
              revoked_at: null,
              last_used_at: null,
            })
            .returning(keyMetadata)
            .executeTakeFirstOrThrow();
          await recordAgentEvent(
            tx,
            key.id,
            workspaceId,
            manager.account_id,
            'delegated.created'
          );
          return key;
        }
      );
      return result
        ? reply.code(201).send(result)
        : reply.code(403).send(denied);
    }
  );

  instance.patch(
    '/workspaces/:workspaceId/keys/:keyId',
    { schema: { params: keyParams, body: keyInput } },
    async (request, reply) => {
      const { workspaceId, keyId } = request.params;
      const {
        name,
        scopes,
        expiresAt,
        allowWorkspaceCreation,
        allowSpaceCreation,
      } = request.body;
      const result = await withManagementKey(
        request.headers.authorization,
        workspaceId,
        async (tx, manager) => {
          if (allowWorkspaceCreation && manager.workspace_id !== null)
            return null;
          const key = await tx
            .selectFrom('agent_keys')
            .selectAll()
            .where('id', '=', keyId)
            .where('workspace_id', '=', workspaceId)
            .forUpdate()
            .executeTakeFirst();
          if (
            !key ||
            key.revoked_at ||
            key.primary_scope_revoked_at ||
            key.expires_at <= new Date()
          )
            return null;
          if (
            manager.workspace_id !== null &&
            (allowWorkspaceCreation !== undefined ||
              (hasGlobalAgentAuthority(key) &&
                (allowSpaceCreation !== undefined ||
                  name !== key.name ||
                  expiresAt.getTime() !== key.expires_at.getTime())))
          )
            return null;
          const target = await agentContext(tx, key.account_id, workspaceId);
          if (
            !target ||
            target.membershipVersion !== key.membership_version ||
            !(await validAgentScopes(tx, target, scopes))
          )
            return null;
          const saved = await tx
            .updateTable('agent_keys')
            .set({
              name,
              scopes: JSON.stringify(scopes),
              expires_at: expiresAt,
              ...(allowWorkspaceCreation !== undefined
                ? { allow_workspace_creation: allowWorkspaceCreation }
                : {}),
              ...(allowSpaceCreation !== undefined
                ? { allow_space_creation: allowSpaceCreation }
                : {}),
            })
            .where('id', '=', keyId)
            .returning(keyMetadata)
            .executeTakeFirstOrThrow();
          await recordAgentEvent(
            tx,
            keyId,
            workspaceId,
            manager.account_id,
            'delegated.updated'
          );
          return manager.workspace_id === null
            ? saved
            : projectWorkspaceKeyMetadata(saved, workspaceId);
        }
      );
      return result ?? reply.code(403).send(denied);
    }
  );

  instance.delete(
    '/workspaces/:workspaceId/keys/:keyId',
    { schema: { params: keyParams } },
    async (request, reply) => {
      const { workspaceId, keyId } = request.params;
      const result = await withManagementKey(
        request.headers.authorization,
        workspaceId,
        async (tx, manager) => {
          const key = await tx
            .selectFrom('agent_keys')
            .select(keyMetadata)
            .where('id', '=', keyId)
            .forUpdate()
            .executeTakeFirst();
          if (!key) return false;
          if (manager.workspace_id !== null || key.workspace_id !== workspaceId)
            return revokeWorkspaceAgentGrant(
              tx,
              key,
              workspaceId,
              manager.account_id
            );
          if (!key.revoked_at) {
            await tx
              .updateTable('agent_keys')
              .set({ revoked_at: new Date() })
              .where('id', '=', keyId)
              .execute();
            await recordAgentEvent(
              tx,
              keyId,
              workspaceId,
              manager.account_id,
              'delegated.revoked'
            );
          }
          return true;
        }
      );
      return reply.code(result ? 204 : 403).send(result ? undefined : denied);
    }
  );

  instance.get(
    '/workspaces/:workspaceId/management-keys',
    { schema: { params: workspace } },
    async (request, reply) => {
      return (
        (await withManagementKey(
          request.headers.authorization,
          request.params.workspaceId,
          (tx) =>
            tx
              .selectFrom('agent_management_keys')
              .select(managementMetadata)
              .where('workspace_id', '=', request.params.workspaceId)
              .execute()
        )) ?? reply.code(403).send(denied)
      );
    }
  );

  instance.delete(
    '/workspaces/:workspaceId/management-keys/:keyId',
    { schema: { params: keyParams } },
    async (request, reply) => {
      const { workspaceId, keyId } = request.params;
      const result = await withManagementKey(
        request.headers.authorization,
        workspaceId,
        async (tx, manager) => {
          const key = await tx
            .selectFrom('agent_management_keys')
            .select('revoked_at')
            .where('id', '=', keyId)
            .where('workspace_id', '=', workspaceId)
            .forUpdate()
            .executeTakeFirst();
          if (!key) return false;
          if (!key.revoked_at) {
            await tx
              .updateTable('agent_management_keys')
              .set({ revoked_at: new Date() })
              .where('id', '=', keyId)
              .execute();
            await recordAgentEvent(
              tx,
              keyId,
              workspaceId,
              manager.account_id,
              'management.revoked'
            );
          }
          return true;
        }
      );
      return reply.code(result ? 204 : 403).send(result ? undefined : denied);
    }
  );

  instance.patch(
    '/workspaces/:workspaceId/users/:userId/role',
    {
      schema: {
        params: workspace.extend({ userId: agentId }),
        body: z.object({
          role: z.enum(['admin', 'collaborator', 'guest', 'none']),
        }),
      },
    },
    async (request, reply) => {
      const { workspaceId, userId } = request.params;
      const { role } = request.body;
      const result = await withManagementKey(
        request.headers.authorization,
        workspaceId,
        async (tx, manager) => {
          const target = await tx
            .selectFrom('users')
            .innerJoin('workspaces', 'workspaces.id', 'users.workspace_id')
            .select([
              'users.account_id',
              'users.role',
              'users.status',
              'workspaces.kind',
            ])
            .where('users.id', '=', userId)
            .where('users.workspace_id', '=', workspaceId)
            .forUpdate('users')
            .executeTakeFirst();
          if (
            !target ||
            target.account_id === manager.account_id ||
            target.role === 'owner'
          )
            return null;
          if (
            manager.workspace_id !== null &&
            (target.role === 'admin' || role === 'admin')
          ) {
            const actor = await activeMember(
              tx,
              manager.account_id,
              workspaceId
            );
            if (actor?.role !== 'owner') return null;
          }
          if (
            role !== 'none' &&
            (target.status !== UserStatus.Active || target.role === 'none') &&
            !allowsWorkspaceInvitations(target.kind)
          )
            return null;
          if (
            manager.purpose === 'membership' &&
            role !== 'none' &&
            (target.status !== UserStatus.Active || target.role === 'none') &&
            !(await canReactivateMembership(tx, manager, workspaceId, userId))
          )
            return null;
          if (
            manager.purpose === 'membership' &&
            role === 'none' &&
            target.status === UserStatus.Active &&
            target.role !== 'none'
          ) {
            // Removing a Workspace member also removes its active Space authority.
            // Keep the same last-active-admin protection used for direct ACL edits.
            const spaces = await tx
              .selectFrom('nodes')
              .select(['id', 'attributes'])
              .where('workspace_id', '=', workspaceId)
              .where('type', '=', 'space')
              .where('parent_id', 'is', null)
              .where(
                sql<boolean>`attributes->'collaborators'->>${userId} = 'admin'`
              )
              .orderBy('id')
              .forUpdate()
              .execute();
            for (const space of spaces) {
              if (
                space.attributes.type === 'space' &&
                !(await hasOtherActiveSpaceAdmin(
                  tx,
                  workspaceId,
                  space.attributes.collaborators,
                  userId
                ))
              )
                return null;
            }
          }
          if (await isRaisedWhileSuspended(tx, target, role)) return null;
          const cleared =
            role !== 'none' &&
            (target.status !== UserStatus.Active || target.role === 'none')
              ? await clearMemberAccessAsManager(
                  tx,
                  { workspaceId, userId },
                  manager.account_id
                )
              : [];
          const saved = await tx
            .updateTable('users')
            .set({
              role,
              status: role === 'none' ? UserStatus.Removed : UserStatus.Active,
              updated_at: new Date(),
              updated_by: manager.account_id,
            })
            .where('id', '=', userId)
            .where('workspace_id', '=', workspaceId)
            .returning(['id', 'account_id', 'role', 'status'])
            .executeTakeFirstOrThrow();
          await recordAgentEvent(
            tx,
            manager.id,
            workspaceId,
            manager.account_id,
            'member.role'
          );
          return { saved, cleared };
        },
        'either'
      );
      if (!result) return reply.code(403).send(denied);
      const { saved, cleared } = result;
      publishClearedAccess(cleared);
      eventBus.publish({
        type: 'user.updated',
        userId: saved.id,
        accountId: saved.account_id,
        workspaceId,
      });
      return saved;
    }
  );

  instance.patch(
    '/workspaces/:workspaceId/spaces/:spaceId/members/:userId',
    {
      schema: {
        params: workspace.extend({ spaceId: agentId, userId: agentId }),
        body: z.object({
          role: z
            .enum(['viewer', 'collaborator', 'editor', 'admin'])
            .nullable(),
        }),
      },
    },
    async (request, reply) => {
      const { workspaceId, spaceId, userId } = request.params;
      const { role } = request.body;
      const result = await withManagementKey(
        request.headers.authorization,
        workspaceId,
        async (tx, manager) => {
          const actor = await activeMember(tx, manager.account_id, workspaceId);
          if (
            !actor ||
            (manager.purpose === 'access' &&
              !hasWorkspaceRole(actor.role, 'admin'))
          )
            return null;
          const target = await tx
            .selectFrom('users')
            .innerJoin('accounts', 'accounts.id', 'users.account_id')
            .select(['users.account_id', 'users.role'])
            .where('users.id', '=', userId)
            .where('users.workspace_id', '=', workspaceId)
            .where('users.status', '=', UserStatus.Active)
            .where('users.role', '!=', 'none')
            .where('accounts.status', '=', AccountStatus.Active)
            .forShare()
            .executeTakeFirst();
          if (
            !target ||
            target.account_id === manager.account_id ||
            (manager.purpose === 'membership' && target.role === 'owner')
          )
            return null;
          const space = await tx
            .selectFrom('nodes')
            .selectAll()
            .where('id', '=', spaceId)
            .where('workspace_id', '=', workspaceId)
            .where('type', '=', 'space')
            .where('parent_id', 'is', null)
            .forUpdate()
            .executeTakeFirst();
          if (
            !space ||
            space.root_id !== space.id ||
            space.attributes.type !== 'space' ||
            (manager.purpose === 'access' &&
              space.attributes.collaborators[actor.id] !== 'admin')
          )
            return null;
          const updates = await fetchNodeUpdates(spaceId, tx);
          const ydoc = new YDoc(updates.map(({ data }) => data));
          const attributes = ydoc.getObject<SpaceAttributes>();
          if (
            manager.purpose === 'membership' &&
            !canManageMembershipSpace(manager, spaceId, attributes)
          )
            return null;
          if (
            manager.purpose === 'access' &&
            attributes.collaborators[actor.id] !== 'admin'
          )
            return null;
          const collaborators = { ...attributes.collaborators };
          if (
            manager.purpose === 'membership' &&
            collaborators[userId] === 'admin' &&
            role !== 'admin' &&
            !(await hasOtherActiveSpaceAdmin(
              tx,
              workspaceId,
              collaborators,
              userId
            ))
          )
            return null;
          if (role === null) delete collaborators[userId];
          else collaborators[userId] = role;
          const update = ydoc.update(spaceAttributesSchema, {
            ...attributes,
            collaborators,
          });
          if (!update) return { updated: null };
          const updated = await persistNodeUpdate(
            tx,
            space,
            actor.id,
            ydoc.getObject<SpaceAttributes>(),
            update
          );
          await recordAgentEvent(
            tx,
            manager.id,
            workspaceId,
            manager.account_id,
            'space.role'
          );
          return { updated };
        },
        'either'
      );
      if (!result) return reply.code(403).send(denied);
      if (result.updated) publishNodeUpdate(result.updated);
      return reply.code(204).send();
    }
  );

  done();
};
