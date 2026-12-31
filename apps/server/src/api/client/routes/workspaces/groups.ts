import { randomBytes } from 'node:crypto';

import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  AccountStatus,
  ApiErrorCode,
  extractNodeRole,
  groupActionSchema,
  hasWorkspaceRole,
  UserStatus,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { canReadChatNode } from '@colanode/server/lib/chat-policy';
import { config } from '@colanode/server/lib/config';
import {
  getUserGroupGrants,
  publishGroupChanges,
  reconcileGroupCollaborations,
} from '@colanode/server/lib/groups';
import { fetchNodeTree, mapNode } from '@colanode/server/lib/nodes';
import {
  setPageFolderScope,
  PageShareScopeError,
} from '@colanode/server/lib/page-share-folder-scope';
import {
  canReachEverything,
  readPartialShareRoot,
  reachRefusals,
  setPageReach,
} from '@colanode/server/lib/page-share-reach';
import { includesSuspendedMember } from '@colanode/server/lib/suspended-members';

export const groupRoutes: FastifyPluginCallbackZod = (instance, _, done) => {
  instance.addHook('onRequest', async (_, reply) => {
    reply.header('Cache-Control', 'private, no-store');
  });
  const canManageTarget = async (
    workspaceId: string,
    userId: string,
    targetId: string
  ) => {
    const rows = await fetchNodeTree(targetId);
    const target = rows.at(-1);
    return (
      target?.workspace_id === workspaceId &&
      rows.every((row) => row.workspace_id === workspaceId) &&
      (target.type === 'space' || target.type === 'page') &&
      (await canReadChatNode(workspaceId, targetId)) &&
      extractNodeRole(rows.map(mapNode), userId) === 'admin'
    );
  };
  instance.get('/', async (request, reply) => {
    const { id: workspaceId, user } = request.workspace;
    if (!hasWorkspaceRole(user.role, 'admin'))
      return reply
        .code(403)
        .send({ message: 'Only workspace administrators can manage groups.' });
    const [groups, memberships, users] = await Promise.all([
      database
        .selectFrom('workspace_groups')
        .select(['id', 'name', 'description'])
        .where('workspace_id', '=', workspaceId)
        .orderBy('name')
        .orderBy('id')
        .execute(),
      database
        .selectFrom('workspace_group_members')
        .select(['group_id', 'user_id'])
        .where('workspace_id', '=', workspaceId)
        .execute(),
      database
        .selectFrom('users')
        .select(['id', 'name'])
        .where('workspace_id', '=', workspaceId)
        .where('status', '=', UserStatus.Active)
        .where('role', '!=', 'none')
        .execute(),
    ]);
    return {
      groups: groups.map((group) => ({
        ...group,
        members: memberships
          .filter((row) => row.group_id === group.id)
          .flatMap((row) => {
            const member = users.find((u) => u.id === row.user_id);
            return member ? [{ userId: member.id, name: member.name }] : [];
          }),
      })),
    };
  });
  instance.get('/mine', async (request) => {
    const { id, user } = request.workspace;
    return { grants: await getUserGroupGrants(id, user.id) };
  });
  instance.get(
    '/targets/:targetId',
    {
      schema: {
        params: z.object({ workspaceId: z.string(), targetId: z.string() }),
      },
    },
    async (request, reply) => {
      const { id: workspaceId, user } = request.workspace;
      if (
        !(await canManageTarget(workspaceId, user.id, request.params.targetId))
      )
        return reply
          .code(404)
          .send({ message: 'Access management is unavailable.' });
      const [groups, grants] = await Promise.all([
        database
          .selectFrom('workspace_groups')
          .select(['id', 'name'])
          .where('workspace_id', '=', workspaceId)
          .orderBy('name')
          .orderBy('id')
          .execute(),
        database
          .selectFrom('workspace_group_grants as grant')
          .innerJoin('workspace_groups as group', 'group.id', 'grant.group_id')
          .select([
            'grant.group_id as groupId',
            'group.name',
            'grant.role',
            'grant.include_folder_descendants as includeFolderDescendants',
            'grant.include_everything as includeEverything',
          ])
          .where('grant.workspace_id', '=', workspaceId)
          .where('group.workspace_id', '=', workspaceId)
          .where('grant.target_id', '=', request.params.targetId)
          .execute(),
      ]);
      const { targetId } = request.params;
      const confirmed = config.partialPageSync
        ? await database
            .selectFrom('group_partial_sync_consents')
            .select('group_id')
            .distinct()
            .where('page_id', '=', targetId)
            .execute()
        : [];
      const confirmedGroups = new Set(
        confirmed.map(({ group_id }) => group_id)
      );
      const listed = [];
      for (const grant of grants)
        listed.push({
          ...grant,
          ...(config.partialPageSync && {
            partialSync: confirmedGroups.has(grant.groupId),
          }),
          seesSpace: await canReachEverything(workspaceId, targetId, {
            kind: 'group',
            groupId: grant.groupId,
          }),
        });
      return { groups, grants: listed, offersEverything: true };
    }
  );
  instance.post(
    '/manage',
    { schema: { body: groupActionSchema } },
    async (request, reply) => {
      const { id: workspaceId, user } = request.workspace;
      const action = request.body;
      if (
        action.action === 'grant.set' &&
        action.includeFolderDescendants !== undefined
      ) {
        try {
          await setPageFolderScope(
            workspaceId,
            user.id,
            action.targetId,
            { kind: 'group', groupId: action.groupId },
            action.includeFolderDescendants,
            action.previewToken
          );
        } catch (error) {
          if (!(error instanceof PageShareScopeError)) throw error;
          return reply.code(error.statusCode).send({ message: error.message });
        }
        publishGroupChanges(workspaceId, []);
        return { groupId: action.groupId };
      }
      const grantAction =
        action.action === 'grant.set' || action.action === 'grant.remove';
      if (!grantAction && !hasWorkspaceRole(user.role, 'admin'))
        return reply.code(403).send({
          message: 'Only workspace administrators can manage groups.',
        });
      if (
        grantAction &&
        !(await canManageTarget(workspaceId, user.id, action.targetId))
      )
        return reply
          .code(404)
          .send({ message: 'Access management is unavailable.' });
      if (action.action === 'grant.set' && !action.role) {
        const { targetId, groupId, includeEverything } = action;
        if (action.confirmPartialSync !== undefined) {
          const confirmedRole = action.confirmPartialSync;
          const applied =
            config.partialPageSync &&
            includeEverything === true &&
            (await database.transaction().execute(async (trx) => {
              const rootId = await readPartialShareRoot(
                trx,
                workspaceId,
                request.account,
                targetId
              );
              if (!rootId) return false;
              const existing = await trx
                .selectFrom('workspace_group_grants')
                .select('group_id')
                .where('workspace_id', '=', workspaceId)
                .where('group_id', '=', groupId)
                .where('target_id', '=', targetId)
                .where('role', '=', confirmedRole)
                .forUpdate()
                .executeTakeFirst();
              if (!existing) return false;
              const members = await trx
                .selectFrom('workspace_group_members as member')
                .innerJoin('users as user', 'user.id', 'member.user_id')
                .innerJoin(
                  'accounts as account',
                  'account.id',
                  'user.account_id'
                )
                .select('member.user_id')
                .where('member.workspace_id', '=', workspaceId)
                .where('member.group_id', '=', groupId)
                .where('user.workspace_id', '=', workspaceId)
                .where('user.status', '=', UserStatus.Active)
                .where('user.role', '!=', 'none')
                .where('account.status', '=', AccountStatus.Active)
                .forShare('member')
                .execute();
              if (!members.length) return false;
              await trx
                .insertInto('group_partial_sync_consents')
                .values(
                  members.map(({ user_id }) => ({
                    group_id: groupId,
                    user_id,
                    page_id: targetId,
                    root_id: rootId,
                  }))
                )
                .onConflict((conflict) =>
                  conflict
                    .columns(['group_id', 'user_id', 'page_id'])
                    .doNothing()
                )
                .execute();
              return true;
            }));
          if (!applied)
            return reply.code(404).send({
              message: 'Group sharing is unavailable or the role has changed.',
            });
          publishGroupChanges(workspaceId, []);
          return { groupId };
        }
        if (includeEverything === undefined)
          return reply.code(400).send({ message: 'Nothing to change.' });
        const reach = await database
          .transaction()
          .execute((trx) =>
            setPageReach(
              trx,
              workspaceId,
              targetId,
              { kind: 'group', groupId },
              includeEverything
            )
          );
        if (reach !== 'done')
          return reply
            .code(reach === 'not-shared' ? 404 : 409)
            .send({ message: reachRefusals[reach] });
        publishGroupChanges(workspaceId, []);
        return { groupId };
      }
      const outcome = await database.transaction().execute(async (trx) => {
        await trx
          .selectFrom('workspaces')
          .select('id')
          .where('id', '=', workspaceId)
          .forUpdate()
          .executeTakeFirstOrThrow();
        let groupId: string;
        if (action.action === 'create') {
          groupId = randomBytes(15).toString('hex');
          await trx
            .insertInto('workspace_groups')
            .values({
              id: groupId,
              workspace_id: workspaceId,
              name: action.name,
              description: action.description,
              created_by: user.id,
              updated_by: user.id,
            })
            .execute();
        } else {
          groupId = action.groupId;
          const group = await trx
            .selectFrom('workspace_groups')
            .select('id')
            .where('id', '=', groupId)
            .where('workspace_id', '=', workspaceId)
            .executeTakeFirst();
          if (!group) return null;
          switch (action.action) {
            case 'update':
              await trx
                .updateTable('workspace_groups')
                .set({
                  name: action.name,
                  description: action.description,
                  updated_by: user.id,
                  updated_at: new Date(),
                })
                .where('id', '=', groupId)
                .where('workspace_id', '=', workspaceId)
                .execute();
              break;
            case 'delete':
              await trx
                .deleteFrom('workspace_groups')
                .where('id', '=', groupId)
                .where('workspace_id', '=', workspaceId)
                .execute();
              break;
            case 'member.add': {
              const member = await trx
                .selectFrom('users')
                .select('id')
                .where('id', '=', action.targetUserId)
                .where('workspace_id', '=', workspaceId)
                .where('status', '=', UserStatus.Active)
                .where('role', '!=', 'none')
                .executeTakeFirst();
              if (!member || (await includesSuspendedMember(trx, [member.id])))
                return null;
              await trx
                .insertInto('workspace_group_members')
                .values({
                  workspace_id: workspaceId,
                  group_id: groupId,
                  user_id: member.id,
                  created_by: user.id,
                })
                .onConflict((oc) =>
                  oc.columns(['group_id', 'user_id']).doNothing()
                )
                .execute();
              break;
            }
            case 'member.remove':
              await trx
                .deleteFrom('workspace_group_members')
                .where('workspace_id', '=', workspaceId)
                .where('group_id', '=', groupId)
                .where('user_id', '=', action.targetUserId)
                .execute();
              break;
            case 'grant.set':
              if (!action.role) return null;
              await trx
                .insertInto('workspace_group_grants')
                .values({
                  workspace_id: workspaceId,
                  group_id: groupId,
                  target_id: action.targetId,
                  role: action.role,
                  created_by: user.id,
                  include_everything:
                    action.includeEverything === true &&
                    (await canReachEverything(
                      workspaceId,
                      action.targetId,
                      { kind: 'group', groupId },
                      trx
                    )),
                })
                .onConflict((oc) =>
                  oc
                    .columns(['group_id', 'target_id'])
                    .doUpdateSet({ role: action.role })
                )
                .execute();
              break;
            case 'grant.remove':
              await trx
                .deleteFrom('workspace_group_grants')
                .where('workspace_id', '=', workspaceId)
                .where('group_id', '=', groupId)
                .where('target_id', '=', action.targetId)
                .execute();
              break;
          }
        }
        const changed = await reconcileGroupCollaborations(
          trx,
          workspaceId,
          user.id
        );
        return { groupId, changed };
      });
      if (!outcome)
        return reply.code(404).send({
          code: ApiErrorCode.NotFound,
          message: 'Group or member is unavailable.',
        });
      publishGroupChanges(workspaceId, outcome.changed);
      return { groupId: outcome.groupId };
    }
  );
  done();
};
