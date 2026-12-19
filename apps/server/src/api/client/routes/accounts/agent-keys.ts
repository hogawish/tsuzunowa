import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import { AccountStatus, hasNodeRole, hasWorkspaceRole } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import {
  activeMember,
  agentContext,
  agentId,
  agentScopes,
  agentTree,
  treeRole,
  keyMetadata,
  newAgentCredential,
  recordAgentEvent,
  validAgentScopes,
  workspaceKeyMetadata,
} from '@colanode/server/lib/agent-keys';
import { config } from '@colanode/server/lib/config';

const keyParams = z.object({ keyId: z.uuid() });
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
const denied = { message: 'Agent key management access denied.' };

export const ownAgentKeyRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addHook('onRequest', (_request, reply, next) => {
    reply.header('Cache-Control', 'private, no-store');
    next();
  });
  instance.get('/', async (request) =>
    database
      .selectFrom('agent_keys')
      .select(keyMetadata)
      .where('account_id', '=', request.account.id)
      .orderBy('created_at', 'desc')
      .execute()
  );
  instance.get(
    '/eligible-spaces/:workspaceId',
    { schema: { params: z.object({ workspaceId: agentId }) } },
    async (request, reply) => {
      const result = await database.transaction().execute(async (tx) => {
        const workspace = await agentContext(
          tx,
          request.account.id,
          request.params.workspaceId
        );
        if (!workspace) return null;
        const roots = await tx
          .selectFrom('nodes')
          .select(['id', 'attributes'])
          .where('workspace_id', '=', workspace.id)
          .where('type', '=', 'space')
          .where('parent_id', 'is', null)
          .orderBy('id')
          .execute();
        const items = [];
        for (const root of roots) {
          const tree = await agentTree(tx, workspace.id, root.id);
          const role = tree && treeRole(tree, workspace);
          if (role && root.attributes.type === 'space') {
            items.push({
              id: root.id,
              name: root.attributes.name,
              write: hasNodeRole(role, 'editor'),
            });
          }
        }
        return items;
      });
      return result ?? reply.code(403).send(denied);
    }
  );
  instance.post(
    '/',
    { schema: { body: keyInput.extend({ workspaceId: agentId }) } },
    async (request, reply) => {
      const accountId = request.account.id;
      const {
        workspaceId,
        name,
        scopes,
        expiresAt,
        allowWorkspaceCreation,
        allowSpaceCreation,
      } = request.body;
      const result = await database.transaction().execute(async (tx) => {
        const workspace = await agentContext(tx, accountId, workspaceId);
        if (!workspace || !(await validAgentScopes(tx, workspace, scopes)))
          return null;
        const credential = newAgentCredential();
        const metadata = await tx
          .insertInto('agent_keys')
          .values({
            id: credential.id,
            account_id: accountId,
            workspace_id: workspaceId,
            name,
            scopes: JSON.stringify(scopes),
            allow_workspace_creation: allowWorkspaceCreation ?? false,
            allow_space_creation: allowSpaceCreation ?? false,
            secret_hash: credential.secretHash,
            claimed_at: new Date(),
            created_at: new Date(),
            expires_at: expiresAt,
            revoked_at: null,
            last_used_at: null,
          })
          .returning(keyMetadata)
          .executeTakeFirstOrThrow();
        await recordAgentEvent(
          tx,
          credential.id,
          workspaceId,
          accountId,
          'created'
        );
        return { ...metadata, token: credential.token };
      });
      return result
        ? reply.code(201).send(result)
        : reply.code(403).send(denied);
    }
  );
  instance.post(
    '/:keyId/claim',
    { schema: { params: keyParams } },
    async (request, reply) => {
      const result = await database.transaction().execute(async (tx) => {
        const key = await tx
          .selectFrom('agent_keys')
          .selectAll()
          .where('id', '=', request.params.keyId)
          .where('account_id', '=', request.account.id)
          .forUpdate()
          .executeTakeFirst();
        if (
          !key ||
          key.revoked_at ||
          key.claimed_at ||
          key.expires_at <= new Date()
        )
          return null;
        const workspace = await agentContext(
          tx,
          key.account_id,
          key.workspace_id
        );
        if (!workspace || !(await validAgentScopes(tx, workspace, key.scopes)))
          return null;
        const credential = newAgentCredential(key.id);
        const metadata = await tx
          .updateTable('agent_keys')
          .set({ secret_hash: credential.secretHash, claimed_at: new Date() })
          .where('id', '=', key.id)
          .returning(keyMetadata)
          .executeTakeFirstOrThrow();
        await recordAgentEvent(
          tx,
          key.id,
          key.workspace_id,
          key.account_id,
          'claimed'
        );
        return { ...metadata, token: credential.token };
      });
      return result ?? reply.code(403).send(denied);
    }
  );
  instance.patch(
    '/:keyId',
    { schema: { params: keyParams, body: keyInput } },
    async (request, reply) => {
      const accountId = request.account.id;
      const { keyId } = request.params;
      const {
        name,
        scopes,
        expiresAt,
        allowWorkspaceCreation,
        allowSpaceCreation,
      } = request.body;
      const result = await database.transaction().execute(async (tx) => {
        const key = await tx
          .selectFrom('agent_keys')
          .select(['workspace_id', 'revoked_at', 'expires_at'])
          .where('id', '=', keyId)
          .where('account_id', '=', accountId)
          .forUpdate()
          .executeTakeFirst();
        if (!key || key.revoked_at || key.expires_at <= new Date()) return null;
        const workspace = await agentContext(tx, accountId, key.workspace_id);
        if (!workspace || !(await validAgentScopes(tx, workspace, scopes)))
          return null;
        const metadata = await tx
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
        await recordAgentEvent(tx, keyId, workspace.id, accountId, 'updated');
        return metadata;
      });
      return result ?? reply.code(403).send(denied);
    }
  );
  instance.delete(
    '/:keyId/created-workspaces/:workspaceId',
    { schema: { params: keyParams.extend({ workspaceId: agentId }) } },
    async (request, reply) => {
      const result = await database.transaction().execute(async (tx) => {
        const key = await tx
          .selectFrom('agent_keys')
          .select('created_workspace_scopes')
          .where('id', '=', request.params.keyId)
          .where('account_id', '=', request.account.id)
          .forUpdate()
          .executeTakeFirst();
        if (!key) return false;
        const next = { ...key.created_workspace_scopes };
        if (next[request.params.workspaceId]) {
          delete next[request.params.workspaceId];
          await tx
            .updateTable('agent_keys')
            .set({ created_workspace_scopes: JSON.stringify(next) })
            .where('id', '=', request.params.keyId)
            .execute();
          await recordAgentEvent(
            tx,
            request.params.keyId,
            request.params.workspaceId,
            request.account.id,
            'workspace.scope.revoked'
          );
        }
        return true;
      });
      return reply.code(result ? 204 : 403).send(result ? undefined : denied);
    }
  );
  instance.delete(
    '/:keyId',
    { schema: { params: keyParams } },
    async (request, reply) => {
      const result = await revokeKey(
        request.params.keyId,
        request.account.id,
        'owner'
      );
      return reply.code(result ? 204 : 403).send(result ? undefined : denied);
    }
  );
  done();
};

async function isOperator(accountId: string) {
  if (!config.administration.operatorAccountIds.includes(accountId))
    return false;
  return !!(await database
    .selectFrom('accounts')
    .select('id')
    .where('id', '=', accountId)
    .where('status', '=', AccountStatus.Active)
    .executeTakeFirst());
}

async function revokeKey(
  keyId: string,
  actor: string,
  authority: 'owner' | 'operator' | 'workspace',
  workspaceId?: string
) {
  return database.transaction().execute(async (tx) => {
    const key = await tx
      .selectFrom('agent_keys')
      .select([
        'account_id',
        'workspace_id',
        'revoked_at',
        'created_workspace_scopes',
      ])
      .where('id', '=', keyId)
      .forUpdate()
      .executeTakeFirst();
    if (!key) return false;
    if (authority === 'owner' && key.account_id !== actor) return false;
    if (authority === 'workspace') {
      if (!workspaceId) return false;
      const member = await activeMember(tx, actor, workspaceId);
      if (!member || !hasWorkspaceRole(member.role, 'admin')) return false;
      if (key.workspace_id !== workspaceId) {
        if (!key.created_workspace_scopes[workspaceId]) return false;
        const scopes = { ...key.created_workspace_scopes };
        delete scopes[workspaceId];
        await tx
          .updateTable('agent_keys')
          .set({ created_workspace_scopes: JSON.stringify(scopes) })
          .where('id', '=', keyId)
          .execute();
        await recordAgentEvent(
          tx,
          keyId,
          workspaceId,
          actor,
          'workspace.scope.revoked'
        );
        return true;
      }
    }
    if (authority === 'operator') {
      const operator = await tx
        .selectFrom('accounts')
        .select('id')
        .where('id', '=', actor)
        .where('status', '=', AccountStatus.Active)
        .forShare()
        .executeTakeFirst();
      if (
        !operator ||
        !config.administration.operatorAccountIds.includes(actor)
      )
        return false;
    }
    if (!key.revoked_at) {
      await tx
        .updateTable('agent_keys')
        .set({ revoked_at: new Date() })
        .where('id', '=', keyId)
        .execute();
      await recordAgentEvent(tx, keyId, key.workspace_id, actor, 'revoked');
    }
    return true;
  });
}

export const serverAgentKeyRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addHook('preHandler', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (!(await isOperator(request.account.id)))
      return reply.code(403).send(denied);
  });
  instance.get(
    '/',
    { schema: { querystring: z.object({ after: z.uuid().optional() }) } },
    async (request) =>
      database
        .selectFrom('agent_keys')
        .select(keyMetadata)
        .$if(!!request.query.after, (q) =>
          q.where('id', '>', request.query.after!)
        )
        .orderBy('id')
        .limit(100)
        .execute()
  );
  instance.get(
    '/:keyId/events',
    { schema: { params: keyParams } },
    async (request) =>
      database
        .selectFrom('agent_key_events')
        .selectAll()
        .where('key_id', '=', request.params.keyId)
        .orderBy('created_at', 'desc')
        .limit(100)
        .execute()
  );
  instance.delete(
    '/:keyId',
    { schema: { params: keyParams } },
    async (request, reply) => {
      const result = await revokeKey(
        request.params.keyId,
        request.account.id,
        'operator'
      );
      return reply.code(result ? 204 : 403).send(result ? undefined : denied);
    }
  );
  done();
};

export const workspaceAgentKeyRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addHook('preHandler', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (!hasWorkspaceRole(request.workspace.user.role, 'admin'))
      return reply.code(403).send(denied);
  });
  instance.get('/', async (request) =>
    database
      .transaction()
      .execute((tx) => workspaceKeyMetadata(tx, request.workspace.id))
  );
  instance.get('/policy', async (request) =>
    database
      .selectFrom('workspaces')
      .select('agent_access_enabled')
      .where('id', '=', request.workspace.id)
      .executeTakeFirstOrThrow()
  );
  instance.patch(
    '/policy',
    { schema: { body: z.object({ enabled: z.boolean() }) } },
    async (request, reply) => {
      const result = await database.transaction().execute(async (tx) => {
        // Serialize membership and policy changes against authorized key work.
        const member = await activeMember(
          tx,
          request.account.id,
          request.workspace.id
        );
        if (!member || !hasWorkspaceRole(member.role, 'admin')) return false;
        await tx
          .updateTable('workspaces')
          .set({ agent_access_enabled: request.body.enabled })
          .where('id', '=', request.workspace.id)
          .execute();
        return true;
      });
      return reply.code(result ? 204 : 403).send(result ? undefined : denied);
    }
  );
  instance.delete(
    '/:keyId',
    { schema: { params: keyParams } },
    async (request, reply) => {
      const result = await revokeKey(
        request.params.keyId,
        request.account.id,
        'workspace',
        request.workspace.id
      );
      return reply.code(result ? 204 : 403).send(result ? undefined : denied);
    }
  );
  done();
};
