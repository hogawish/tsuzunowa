import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import { database } from '@colanode/server/data/database';
import {
  agentId,
  newAgentCredential,
  recordAgentEvent,
  activeMember,
} from '@colanode/server/lib/agent-keys';
import {
  canDelegateManagement,
  membershipGrant,
  managementMetadata,
} from '@colanode/server/lib/agent-management';
import { isBackupStatusConfigured } from '@colanode/server/lib/backup-status';

const denied = { message: 'Management delegation unavailable.' };
export const ownManagementRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addHook('onRequest', (_request, reply, next) => {
    reply.header('Cache-Control', 'private, no-store');
    next();
  });
  instance.get(
    '/capabilities/:workspaceId',
    { schema: { params: z.object({ workspaceId: agentId }) } },
    async (request) =>
      database.transaction().execute(async (tx) => {
        const server = await canDelegateManagement(
          tx,
          request.account.id,
          null
        );
        return {
          workspace: await canDelegateManagement(
            tx,
            request.account.id,
            request.params.workspaceId
          ),
          server,
          membership: !!(await membershipGrant(
            tx,
            request.account.id,
            request.params.workspaceId
          )),
          // Whether there is a backup status to show, and keys for it to issue.
          backups: server && isBackupStatusConfigured(),
        };
      })
  );
  instance.get('/', async (request) =>
    database
      .selectFrom('agent_management_keys')
      .select(managementMetadata)
      .where('account_id', '=', request.account.id)
      .orderBy('created_at', 'desc')
      .execute()
  );
  instance.post(
    '/',
    {
      schema: {
        body: z.object({
          workspaceId: agentId.nullable(),
          purpose: z
            .enum(['access', 'membership', 'backup-status'])
            .default('access'),
          name: z.string().trim().min(1).max(120),
          expiresAt: z.iso
            .datetime({ offset: true })
            .transform((value) => new Date(value))
            .refine((value) => value > new Date()),
        }),
      },
    },
    async (request, reply) => {
      const actor = request.account.id;
      const { workspaceId, name, expiresAt, purpose } = request.body;
      if (purpose === 'backup-status' && workspaceId !== null)
        return reply.code(403).send(denied);
      const result = await database.transaction().execute(async (tx) => {
        const grant =
          purpose === 'membership'
            ? await membershipGrant(tx, actor, workspaceId)
            : null;
        if (
          !(await (purpose === 'membership'
            ? !!grant
            : canDelegateManagement(tx, actor, workspaceId)))
        )
          return null;
        const member =
          workspaceId !== null
            ? await activeMember(tx, actor, workspaceId)
            : null;
        if (workspaceId !== null && !member) return null;
        const credential = newAgentCredential(undefined, 'tzn_manage_');
        const metadata = await tx
          .insertInto('agent_management_keys')
          .values({
            id: credential.id,
            account_id: actor,
            workspace_id: workspaceId,
            purpose,
            membership_grant_id: grant?.grant_id ?? null,
            membership_version: member?.membership_version ?? 0,
            name,
            secret_hash: credential.secretHash,
            created_at: new Date(),
            expires_at: expiresAt,
            revoked_at: null,
            last_used_at: null,
          })
          .returning(managementMetadata)
          .executeTakeFirstOrThrow();
        await recordAgentEvent(
          tx,
          credential.id,
          workspaceId,
          actor,
          'management.created'
        );
        return { ...metadata, token: credential.token };
      });
      return result
        ? reply.code(201).send(result)
        : reply.code(403).send(denied);
    }
  );
  instance.delete(
    '/:keyId',
    { schema: { params: z.object({ keyId: z.uuid() }) } },
    async (request, reply) => {
      const result = await database.transaction().execute(async (tx) => {
        const key = await tx
          .selectFrom('agent_management_keys')
          .select(['id', 'workspace_id', 'revoked_at'])
          .where('account_id', '=', request.account.id)
          .where('id', '=', request.params.keyId)
          .forUpdate()
          .executeTakeFirst();
        if (!key) return false;
        if (!key.revoked_at) {
          await tx
            .updateTable('agent_management_keys')
            .set({ revoked_at: new Date() })
            .where('id', '=', key.id)
            .execute();
          await recordAgentEvent(
            tx,
            key.id,
            key.workspace_id,
            request.account.id,
            'management.revoked'
          );
        }
        return true;
      });
      return reply.code(result ? 204 : 403).send(result ? undefined : denied);
    }
  );
  done();
};
// Device-authenticated operator controls for delegated management keys.
export const adminManagementRoutes: FastifyPluginCallbackZod<{
  workspace?: boolean;
}> = (instance, options, done) => {
  const isWorkspace = options.workspace === true;
  instance.addHook('onRequest', (_request, reply, next) => {
    reply.header('Cache-Control', 'private, no-store');
    next();
  });
  instance.get('/', async (request, reply) => {
    const workspaceId = isWorkspace ? request.workspace.id : null;
    const result = await database.transaction().execute(async (tx) => {
      if (!(await canDelegateManagement(tx, request.account.id, workspaceId)))
        return null;
      return tx
        .selectFrom('agent_management_keys')
        .select(managementMetadata)
        .$if(workspaceId !== null, (q) =>
          q.where('workspace_id', '=', workspaceId)
        )
        .orderBy('created_at', 'desc')
        .execute();
    });
    return result ?? reply.code(403).send(denied);
  });
  instance.delete(
    '/:keyId',
    { schema: { params: z.object({ keyId: z.uuid() }) } },
    async (request, reply) => {
      const workspaceId = isWorkspace ? request.workspace.id : null;
      const result = await database.transaction().execute(async (tx) => {
        const key = await tx
          .selectFrom('agent_management_keys')
          .select(['workspace_id', 'revoked_at'])
          .where('id', '=', request.params.keyId)
          .forUpdate()
          .executeTakeFirst();
        if (
          !key ||
          (workspaceId !== null && key.workspace_id !== workspaceId) ||
          !(await canDelegateManagement(tx, request.account.id, workspaceId))
        )
          return false;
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
            request.account.id,
            'management.revoked'
          );
        }
        return true;
      });
      return reply.code(result ? 204 : 403).send(result ? undefined : denied);
    }
  );
  done();
};
