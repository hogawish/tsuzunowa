import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import {
  AccountStatus,
  generateId,
  generateFractionalIndex,
  getNodeModel,
  IdType,
  richTextContentSchema,
  workspaceCreateInputSchema,
  type DatabaseViewAttributes,
  type NodeAttributes,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import {
  agentContextForKey,
  agentWorkspaceIds,
  agentId,
  agentScopes,
  authorizedAgentTree,
  lockAgentKey,
  readAgentCredential,
  recordAgentEvent,
  withAgentKey,
} from '@colanode/server/lib/agent-keys';
import { canCreateSpace } from '@colanode/server/lib/creation-policy';
import { persistDocumentUpdate } from '@colanode/server/lib/documents';
import { eventBus } from '@colanode/server/lib/event-bus';
import {
  fetchNodeUpdates,
  mapNode,
  persistNodeCreation,
  persistNodeUpdate,
  publishNodeUpdate,
} from '@colanode/server/lib/nodes';
import { isDeviceApiRateLimited } from '@colanode/server/lib/rate-limits';
import { createWorkspace } from '@colanode/server/lib/workspaces';

const denied = { message: 'Agent creation or target unavailable.' };
const workspaceParams = z.object({ workspaceId: agentId });
const nodeParams = workspaceParams.extend({ nodeId: agentId });
const name = z.string().trim().min(1).max(2000);
const revision = z.string().regex(/^\d+$/);

function publishCreated(
  result: NonNullable<Awaited<ReturnType<typeof persistNodeCreation>>>
) {
  const node = result.createdNode;
  eventBus.publish({
    type: 'node.created',
    nodeId: node.id,
    rootId: node.root_id,
    workspaceId: node.workspace_id,
  });
  for (const collaboration of result.createdCollaborations) {
    eventBus.publish({
      type: 'collaboration.created',
      collaboratorId: collaboration.collaborator_id,
      nodeId: node.id,
      workspaceId: node.workspace_id,
    });
  }
}

export const agentProvisioningRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (await isDeviceApiRateLimited('agent-ip:' + request.ip))
      return reply.code(429).send({ message: 'Too many Agent API requests.' });
  });

  instance.get('/workspaces', async (request, reply) => {
    const credential = readAgentCredential(request.headers.authorization);
    if (!credential) return reply.code(403).send(denied);
    const result = await database.transaction().execute(async (tx) => {
      const key = await lockAgentKey(tx, credential);
      if (!key) return null;
      const account = await tx
        .selectFrom('accounts')
        .select('id')
        .where('id', '=', key.account_id)
        .where('status', '=', AccountStatus.Active)
        .forShare()
        .executeTakeFirst();
      if (!account) return null;
      const workspaces = [];
      for (const id of agentWorkspaceIds(key)) {
        const context = await agentContextForKey(tx, key, id);
        if (!context) continue;
        const row = await tx
          .selectFrom('workspaces')
          .select(['id', 'name', 'kind'])
          .where('id', '=', id)
          .executeTakeFirstOrThrow();
        workspaces.push(row);
      }
      await tx
        .updateTable('agent_keys')
        .set({ last_used_at: new Date() })
        .where('id', '=', key.id)
        .execute();
      await recordAgentEvent(
        tx,
        key.id,
        null,
        key.account_id,
        'workspaces.list'
      );
      return {
        workspaces,
        allowWorkspaceCreation: key.allow_workspace_creation,
        allowSpaceCreation: key.allow_space_creation,
      };
    });
    return result ?? reply.code(403).send(denied);
  });

  instance.post(
    '/workspaces',
    { schema: { body: workspaceCreateInputSchema } },
    async (request, reply) => {
      const credential = readAgentCredential(request.headers.authorization);
      if (!credential) return reply.code(403).send(denied);
      // Get the candidate account for the shared workspace creation service; the
      // key and account are checked again under locks before the insert.
      const actor = await database
        .selectFrom('agent_keys')
        .innerJoin('accounts', 'accounts.id', 'agent_keys.account_id')
        .selectAll('accounts')
        .where('agent_keys.id', '=', credential.id)
        .where('accounts.status', '=', AccountStatus.Active)
        .executeTakeFirst();
      if (!actor) return reply.code(403).send(denied);
      const result = await createWorkspace(actor, request.body, {
        authorize: async (tx) => {
          const key = await lockAgentKey(tx, credential);
          if (
            !key ||
            key.account_id !== actor.id ||
            !key.allow_workspace_creation
          )
            return false;
          const account = await tx
            .selectFrom('accounts')
            .select('id')
            .where('id', '=', actor.id)
            .where('status', '=', AccountStatus.Active)
            .forUpdate()
            .executeTakeFirst();
          return !!account;
        },
        onCreated: async (tx, ids) => {
          const key = await tx
            .selectFrom('agent_keys')
            .select('created_workspace_scopes')
            .where('id', '=', credential.id)
            .executeTakeFirstOrThrow();
          await tx
            .updateTable('agent_keys')
            .set({
              created_workspace_scopes: JSON.stringify({
                ...key.created_workspace_scopes,
                [ids.workspaceId]: { [ids.spaceId]: 'write' },
              }),
              last_used_at: new Date(),
            })
            .where('id', '=', credential.id)
            .execute();
          await recordAgentEvent(
            tx,
            credential.id,
            ids.workspaceId,
            actor.id,
            'workspace.create'
          );
        },
      });
      return result && typeof result !== 'string'
        ? reply.code(201).send(result)
        : reply.code(403).send(denied);
    }
  );

  instance.post(
    '/workspaces/:workspaceId/spaces',
    {
      schema: {
        params: workspaceParams,
        body: z.object({ name, description: z.string().max(10000).optional() }),
      },
    },
    async (request, reply) => {
      const result = await withAgentKey(
        request.headers.authorization,
        request.params.workspaceId,
        async (tx, workspace, scopes, keyId) => {
          const key = await tx
            .selectFrom('agent_keys')
            .select([
              'workspace_id',
              'allow_space_creation',
              'created_workspace_scopes',
            ])
            .where('id', '=', keyId)
            .executeTakeFirstOrThrow();
          if (
            !key.allow_space_creation ||
            !(await canCreateSpace(workspace, tx))
          )
            return null;
          const id = generateId(IdType.Space);
          const next = { ...scopes, [id]: 'write' as const };
          if (!agentScopes.safeParse(next).success) return null;
          const attributes = {
            type: 'space' as const,
            name: request.body.name,
            description: request.body.description,
            visibility: 'private' as const,
            collaborators: { [workspace.user.id]: 'admin' as const },
          };
          if (
            !getNodeModel('space').canCreate({
              user: { ...workspace.user, workspaceId: workspace.id },
              tree: [],
              attributes,
            })
          )
            return null;
          const created = await persistNodeCreation(tx, {
            nodeId: id,
            rootId: id,
            workspaceId: workspace.id,
            userId: workspace.user.id,
            attributes,
          });
          if (!created) throw new Error('Could not create Space.');
          const pageId = generateId(IdType.Page);
          const page = await persistNodeCreation(tx, {
            nodeId: pageId,
            rootId: id,
            workspaceId: workspace.id,
            userId: workspace.user.id,
            attributes: { type: 'page', name: 'Home', parentId: id },
          });
          if (!page) throw new Error('Could not create Home page.');
          await tx
            .updateTable('agent_keys')
            .set(
              workspace.id === key.workspace_id
                ? { scopes: JSON.stringify(next) }
                : {
                    created_workspace_scopes: JSON.stringify({
                      ...key.created_workspace_scopes,
                      [workspace.id]: next,
                    }),
                  }
            )
            .where('id', '=', keyId)
            .execute();
          await recordAgentEvent(
            tx,
            keyId,
            workspace.id,
            workspace.user.accountId,
            'space.create'
          );
          return { created, page };
        }
      );
      if (!result) return reply.code(403).send(denied);
      publishCreated(result.created);
      publishCreated(result.page);
      return reply.code(201).send({
        id: result.created.createdNode.id,
        homeId: result.page.createdNode.id,
      });
    }
  );

  instance.post(
    '/workspaces/:workspaceId/nodes/:nodeId/children',
    {
      schema: {
        params: nodeParams,
        body: z.discriminatedUnion('type', [
          z.object({ type: z.literal('page'), name }),
          z.object({ type: z.literal('folder'), name }),
          z.object({
            type: z.literal('database'),
            name,
            textFields: z.array(name).max(50).default([]),
          }),
          z.object({
            type: z.literal('record'),
            name,
            fields: z.record(agentId, z.string().max(100000)).default({}),
          }),
        ]),
      },
    },
    async (request, reply) => {
      const result = await withAgentKey(
        request.headers.authorization,
        request.params.workspaceId,
        async (tx, workspace, scopes, keyId) => {
          const tree = await authorizedAgentTree(
            tx,
            workspace,
            scopes,
            request.params.nodeId,
            true
          );
          if (!tree) return null;
          const parent = mapNode(tree.at(-1)!);
          const input = request.body;
          // Match legitimate containment. Records can only belong to their own DB.
          if (
            input.type === 'record'
              ? parent.type !== 'database'
              : !['space', 'folder', 'page', 'record'].includes(parent.type)
          )
            return null;
          if (
            tree.some(
              (row) =>
                'publicationId' in row.attributes &&
                !!row.attributes.publicationId
            )
          )
            return null;
          let attributes: NodeAttributes;
          let id: string;
          if (input.type === 'page' || input.type === 'folder') {
            id = generateId(
              input.type === 'page' ? IdType.Page : IdType.Folder
            );
            attributes = {
              type: input.type,
              name: input.name,
              parentId: parent.id,
            };
          } else if (input.type === 'database') {
            id = generateId(IdType.Database);
            const fields: Record<
              string,
              { id: string; type: 'text'; name: string; index: string }
            > = {};
            let last: string | undefined;
            for (const label of input.textFields) {
              const fieldId = generateId(IdType.Field),
                index = generateFractionalIndex(last);
              last = index;
              fields[fieldId] = {
                id: fieldId,
                type: 'text',
                name: label,
                index,
              };
            }
            attributes = {
              type: 'database',
              name: input.name,
              parentId: parent.id,
              fields,
            };
          } else {
            if (parent.type !== 'database') return null;
            id = generateId(IdType.Record);
            const fields: Record<string, { type: 'text'; value: string }> = {};
            for (const [fieldId, value] of Object.entries(input.fields)) {
              if (parent.fields[fieldId]?.type !== 'text') return null;
              fields[fieldId] = { type: 'text', value };
            }
            attributes = {
              type: 'record',
              name: input.name,
              parentId: parent.id,
              databaseId: parent.id,
              fields,
            };
          }
          const model = getNodeModel(attributes.type);
          if (
            !model.canCreate({
              user: { ...workspace.user, workspaceId: workspace.id },
              tree: tree.map(mapNode),
              attributes,
            })
          )
            return null;
          const created = await persistNodeCreation(tx, {
            nodeId: id,
            rootId: tree[0]!.id,
            workspaceId: workspace.id,
            userId: workspace.user.id,
            attributes,
          });
          if (!created) throw new Error('Node creation failed.');
          let view = null;
          if (attributes.type === 'database') {
            const viewAttributes: DatabaseViewAttributes = {
              type: 'database_view',
              name: 'Default',
              layout: 'table',
              index: generateFractionalIndex(null, null),
              parentId: id,
            };
            if (
              !getNodeModel('database_view').canCreate({
                user: { ...workspace.user, workspaceId: workspace.id },
                tree: [...tree.map(mapNode), mapNode(created.createdNode)],
                attributes: viewAttributes,
              })
            )
              throw new Error('Default database view creation forbidden.');
            view = await persistNodeCreation(tx, {
              nodeId: generateId(IdType.DatabaseView),
              rootId: tree[0]!.id,
              workspaceId: workspace.id,
              userId: workspace.user.id,
              attributes: viewAttributes,
            });
            if (!view)
              throw new Error('Default database view creation failed.');
          }
          await recordAgentEvent(
            tx,
            keyId,
            workspace.id,
            workspace.user.accountId,
            'node.create'
          );
          return { created, view };
        }
      );
      if (!result) return reply.code(403).send(denied);
      publishCreated(result.created);
      if (result.view) publishCreated(result.view);
      return reply.code(201).send({
        id: result.created.createdNode.id,
        type: result.created.createdNode.type,
        revision: result.created.createdNode.revision,
      });
    }
  );

  instance.patch(
    '/workspaces/:workspaceId/nodes/:nodeId/name',
    {
      schema: {
        params: nodeParams,
        body: z.object({ name, expectedRevision: revision }),
      },
    },
    async (request, reply) => {
      const result = await withAgentKey(
        request.headers.authorization,
        request.params.workspaceId,
        async (tx, workspace, scopes, keyId) => {
          const tree = await authorizedAgentTree(
            tx,
            workspace,
            scopes,
            request.params.nodeId,
            true
          );
          if (!tree) return null;
          const leaf = tree.at(-1)!;
          const node = mapNode(leaf);
          if (
            !['space', 'page', 'folder', 'database', 'record'].includes(
              node.type
            ) ||
            !('name' in leaf.attributes)
          )
            return null;
          if (leaf.revision !== request.body.expectedRevision)
            return 'conflict' as const;
          const ydoc = new YDoc(
            (await fetchNodeUpdates(leaf.id, tx)).map(({ data }) => data)
          );
          const current = ydoc.getObject<NodeAttributes>();
          if (!('name' in current)) return null;
          const model = getNodeModel(leaf.type);
          const attributes = { ...current, name: request.body.name };
          if (
            !model.canUpdateAttributes({
              user: { ...workspace.user, workspaceId: workspace.id },
              node,
              tree: tree.map(mapNode),
              attributes,
            })
          )
            return null;
          const delta = ydoc.update(model.attributesSchema, attributes);
          if (!delta) return { updated: null, revision: leaf.revision };
          const updated = await persistNodeUpdate(
            tx,
            leaf,
            workspace.user.id,
            ydoc.getObject<NodeAttributes>(),
            delta
          );
          await recordAgentEvent(
            tx,
            keyId,
            workspace.id,
            workspace.user.accountId,
            'node.rename'
          );
          return { updated, revision: updated.updatedNode.revision };
        }
      );
      if (result === 'conflict')
        return reply.code(409).send({ message: 'Node revision changed.' });
      if (!result) return reply.code(403).send(denied);
      if (result.updated) publishNodeUpdate(result.updated);
      return { revision: result.revision };
    }
  );

  instance.patch(
    '/workspaces/:workspaceId/nodes/:nodeId/body/paragraphs/:blockId',
    {
      schema: {
        params: nodeParams.extend({ blockId: agentId }),
        body: z.object({
          expectedRevision: revision,
          text: z.string().max(100000),
        }),
      },
    },
    async (request, reply) => {
      const result = await withAgentKey(
        request.headers.authorization,
        request.params.workspaceId,
        async (tx, workspace, scopes, keyId) => {
          const tree = await authorizedAgentTree(
            tx,
            workspace,
            scopes,
            request.params.nodeId,
            true
          );
          const leaf = tree?.at(-1);
          if (!leaf || !tree || !['page', 'record'].includes(leaf.type))
            return null;
          const node = mapNode(leaf);
          if (
            !getNodeModel(leaf.type).canUpdateDocument({
              user: { ...workspace.user, workspaceId: workspace.id },
              node,
              tree: tree.map(mapNode),
            })
          )
            return null;
          const document = await tx
            .selectFrom('documents')
            .select('revision')
            .where('workspace_id', '=', workspace.id)
            .where('id', '=', leaf.id)
            .forUpdate()
            .executeTakeFirst();
          if (document?.revision !== request.body.expectedRevision)
            return 'conflict' as const;
          const updates = await tx
            .selectFrom('document_updates')
            .select('data')
            .where('workspace_id', '=', workspace.id)
            .where('document_id', '=', leaf.id)
            .orderBy('revision')
            .execute();
          const ydoc = new YDoc(updates.map((row) => row.data));
          const parsed = richTextContentSchema.safeParse(ydoc.getObject());
          if (!parsed.success) return null;
          const content = parsed.data;
          const block = content.blocks[request.params.blockId];
          // Scope this edit to an existing plain text paragraph. Preserve every other block and reference.
          if (
            !block ||
            block.type !== 'paragraph' ||
            block.parentId !== leaf.id ||
            block.content?.some(
              (inline) =>
                inline.type !== 'text' ||
                !!inline.marks?.length ||
                !!inline.attrs
            )
          )
            return null;
          block.content = request.body.text
            ? [{ type: 'text', text: request.body.text }]
            : [];
          const delta = ydoc.update(richTextContentSchema, content);
          if (!delta)
            return { revision: document.revision, rootId: tree[0]!.id };
          const saved = await persistDocumentUpdate(
            tx,
            {
              workspaceId: workspace.id,
              documentId: leaf.id,
              userId: workspace.user.id,
              expectedRevision: request.body.expectedRevision,
              rootId: tree[0]!.id,
            },
            delta,
            content
          );
          await recordAgentEvent(
            tx,
            keyId,
            workspace.id,
            workspace.user.accountId,
            'body.paragraph.update'
          );
          return {
            revision: saved.updatedDocument.revision,
            rootId: tree[0]!.id,
          };
        }
      );
      if (result === 'conflict')
        return reply.code(409).send({ message: 'Document revision changed.' });
      if (!result) return reply.code(403).send(denied);
      eventBus.publish({
        type: 'document.updated',
        workspaceId: request.params.workspaceId,
        documentId: request.params.nodeId,
      });
      eventBus.publish({
        type: 'document.update.created',
        workspaceId: request.params.workspaceId,
        documentId: request.params.nodeId,
        rootId: result.rootId,
      });
      return { revision: result.revision };
    }
  );
  done();
};
