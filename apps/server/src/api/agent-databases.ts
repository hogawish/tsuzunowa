import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import type { Transaction } from 'kysely';
import { z } from 'zod/v4';

import {
  AGENT_DATABASE_LIMITS,
  AgentInputError,
  agentViewsSchema,
  buildAgentFields,
  buildAgentRecords,
  buildAgentRecordUpdates,
  buildAgentValues,
  buildAgentView,
  compareString,
  type DatabaseNode,
  type DatabaseViewAttributes,
  type FieldAttributes,
  generateFractionalIndex,
  generateId,
  getDatabaseViewLayout,
  getNodeModel,
  IdType,
  type NodeAttributes,
  parseAgentInput,
} from '@colanode/core';
import type { DatabaseSchema, SelectNode } from '@colanode/server/data/schema';
import {
  agentId,
  AgentLockedError,
  authorizedAgentTree,
  recordAgentEvent,
  withAgentKey,
} from '@colanode/server/lib/agent-keys';
import {
  changeAgentRecords,
  readAgentRecords,
} from '@colanode/server/lib/agent-records';
import {
  agentNodeParams,
  agentRevision,
  answerAgentInput,
  guardAgentRequests,
  inTurnOfKey,
} from '@colanode/server/lib/agent-requests';
import {
  mapNode,
  persistNodeCreation,
  publishNodeCreation,
  publishNodeUpdate,
} from '@colanode/server/lib/nodes';
import type { WorkspaceContext } from '@colanode/server/types/api';

const denied = { message: 'Agent creation or target unavailable.' };
const name = z.string().trim().min(1).max(2000);
const databaseSchema = z.strictObject({
  name,
  fields: z.unknown().optional(),
  views: z.unknown().optional(),
});
const recordsSchema = z.strictObject({ records: z.unknown().optional() });
const recordsPage = z.object({
  after: agentId.optional(),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(AGENT_DATABASE_LIMITS.records)
    .default(AGENT_DATABASE_LIMITS.records),
  includeArchived: z.enum(['true', 'false']).optional(),
});
const valuesSchema = z.strictObject({
  expectedRevision: agentRevision,
  name: name.optional(),
  values: z.unknown().optional(),
});
const viewSchema = z.strictObject({ view: z.unknown().optional() });

const describeFields = (fields: Record<string, FieldAttributes>) =>
  Object.values(fields)
    .sort((a, b) => compareString(a.index, b.index))
    .map((field) => ({
      id: field.id,
      name: field.name,
      type: field.type,
      ...('options' in field && {
        options: Object.values(field.options ?? {})
          .sort((a, b) => compareString(a.index, b.index))
          .map((option) => ({ id: option.id, name: option.name })),
      }),
    }));

/** Creates a node below `tree`, or answers null if its rules forbid that. */
const createNode = async (
  tx: Transaction<DatabaseSchema>,
  workspace: WorkspaceContext,
  tree: readonly SelectNode[],
  type: IdType,
  attributes: NodeAttributes
) => {
  if (
    !getNodeModel(attributes.type).canCreate({
      user: { ...workspace.user, workspaceId: workspace.id },
      tree: tree.map(mapNode),
      attributes,
    })
  )
    return null;
  const created = await persistNodeCreation(tx, {
    nodeId: generateId(type),
    rootId: tree[0]!.id,
    workspaceId: workspace.id,
    userId: workspace.user.id,
    attributes,
  });
  // Thrown, so that the nodes created before it are taken back.
  if (!created) throw new Error('Node creation failed.');
  return created;
};

const listViews = async (
  tx: Transaction<DatabaseSchema>,
  workspace: WorkspaceContext,
  databaseId: string
) => {
  const rows = await tx
    .selectFrom('nodes')
    .selectAll()
    .where('workspace_id', '=', workspace.id)
    .where('parent_id', '=', databaseId)
    .where('type', '=', 'database_view')
    .execute();
  return rows
    .map(mapNode)
    .filter((node) => node.type === 'database_view')
    .sort((a, b) => compareString(a.index, b.index));
};

export const agentDatabaseRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  guardAgentRequests(instance);
  const schema = { params: agentNodeParams };

  instance.post(
    '/workspaces/:workspaceId/nodes/:nodeId/databases',
    { schema },
    (request, reply) =>
      answerAgentInput(reply, async () => {
        const { workspaceId, nodeId } = request.params;
        const result = await withAgentKey(
          request.headers.authorization,
          workspaceId,
          async (tx, workspace, scopes, keyId) => {
            const input = parseAgentInput(databaseSchema, request.body, '');
            const fields = buildAgentFields(input.fields ?? []);
            const requested = parseAgentInput(
              agentViewsSchema,
              input.views ?? [],
              'views'
            );
            const views =
              requested.length > 0
                ? requested
                : [{ layout: 'table', name: 'Default' }];
            let index: string | null = null;
            const viewAttributes = views.map((view, position) => {
              index = generateFractionalIndex(index, null);
              return buildAgentView({
                databaseId: '',
                fields,
                index,
                view,
                path: `views[${position}]`,
              });
            });

            const tree = await authorizedAgentTree(
              tx,
              workspace,
              scopes,
              nodeId,
              true
            );
            if (
              !tree ||
              !['space', 'folder', 'page', 'record'].includes(tree.at(-1)!.type)
            )
              return null;
            const database = await createNode(
              tx,
              workspace,
              tree,
              IdType.Database,
              { type: 'database', name: input.name, parentId: nodeId, fields }
            );
            if (!database) return null;
            const id = database.createdNode.id;
            const created = [];
            for (const attributes of viewAttributes) {
              const view = await createNode(
                tx,
                workspace,
                [...tree, database.createdNode],
                IdType.DatabaseView,
                { ...attributes, parentId: id }
              );
              if (!view) throw new Error('Database view creation forbidden.');
              created.push({ view, attributes });
            }
            await recordAgentEvent(
              tx,
              keyId,
              workspace.id,
              workspace.user.accountId,
              'database.create'
            );
            return { database, created, fields };
          }
        );
        if (!result) return reply.code(403).send(denied);
        publishNodeCreation(result.database);
        for (const { view } of result.created) publishNodeCreation(view);
        return reply.code(201).send({
          id: result.database.createdNode.id,
          revision: result.database.createdNode.revision,
          fields: describeFields(result.fields),
          views: result.created.map(({ view, attributes }) => ({
            id: view.createdNode.id,
            name: attributes.name,
            layout: getDatabaseViewLayout(attributes),
          })),
        });
      })
  );

  instance.post(
    '/workspaces/:workspaceId/nodes/:nodeId/records',
    { schema },
    (request, reply) =>
      answerAgentInput(reply, async () => {
        const { workspaceId, nodeId } = request.params;
        const result = await withAgentKey(
          request.headers.authorization,
          workspaceId,
          async (tx, workspace, scopes, keyId) => {
            const input = parseAgentInput(recordsSchema, request.body, '');
            const tree = await authorizedAgentTree(
              tx,
              workspace,
              scopes,
              nodeId,
              true
            );
            const parent = tree && mapNode(tree.at(-1)!);
            if (!tree || parent?.type !== 'database') return null;
            const created = [];
            for (const record of buildAgentRecords(
              parent.fields,
              input.records
            )) {
              const node = await createNode(
                tx,
                workspace,
                tree,
                IdType.Record,
                {
                  type: 'record',
                  parentId: nodeId,
                  databaseId: nodeId,
                  ...record,
                }
              );
              // The rows of one database share one answer: the first is refused
              // before anything is written, or none is.
              if (!node) return null;
              created.push(node);
            }
            await recordAgentEvent(
              tx,
              keyId,
              workspace.id,
              workspace.user.accountId,
              'records.create'
            );
            return created;
          }
        );
        if (!result) return reply.code(403).send(denied);
        result.forEach(publishNodeCreation);
        return reply.code(201).send({
          records: result.map(({ createdNode }) => ({
            id: createdNode.id,
            revision: createdNode.revision,
          })),
        });
      })
  );

  instance.patch(
    '/workspaces/:workspaceId/nodes/:nodeId/values',
    { schema },
    (request, reply) =>
      answerAgentInput(reply, async () => {
        const { workspaceId, nodeId } = request.params;
        const result = await withAgentKey(
          request.headers.authorization,
          workspaceId,
          async (tx, workspace, scopes, keyId) => {
            const input = parseAgentInput(valuesSchema, request.body, '');
            const tree = await authorizedAgentTree(
              tx,
              workspace,
              scopes,
              nodeId,
              true
            );
            const parent = tree?.at(-2) && mapNode(tree.at(-2)!);
            if (tree?.at(-1)?.type !== 'record' || parent?.type !== 'database')
              return null;
            const { outcomes, updates } = await changeAgentRecords(
              tx,
              workspace,
              tree.slice(0, -1),
              [
                {
                  id: nodeId,
                  expectedRevision: input.expectedRevision,
                  name: input.name,
                  values: buildAgentValues(parent.fields, input.values ?? {}),
                },
              ]
            );
            const { status, revision } = outcomes[0]!;
            if (status === 'locked') throw new AgentLockedError('record');
            if (status === 'unavailable') return null;
            if (!revision) return 'conflict' as const;
            if (updates.length > 0)
              await recordAgentEvent(
                tx,
                keyId,
                workspace.id,
                workspace.user.accountId,
                'record.values.update'
              );
            return { updates, revision };
          }
        );
        if (result === 'conflict')
          return reply.code(409).send({ message: 'Record revision changed.' });
        if (!result) return reply.code(403).send(denied);
        result.updates.forEach(publishNodeUpdate);
        return { revision: result.revision };
      })
  );

  instance.get(
    '/workspaces/:workspaceId/nodes/:nodeId/records',
    { schema: { ...schema, querystring: recordsPage } },
    async (request, reply) => {
      const { workspaceId, nodeId } = request.params;
      const { after, limit, includeArchived } = request.query;
      const { authorization } = request.headers;
      const result = await inTurnOfKey(authorization, () =>
        withAgentKey(
          authorization,
          workspaceId,
          async (tx, workspace, scopes) => {
            const tree = await authorizedAgentTree(
              tx,
              workspace,
              scopes,
              nodeId
            );
            if (tree?.at(-1)?.type !== 'database') return null;
            return readAgentRecords(
              tx,
              workspace,
              tree,
              { after, limit, includeArchived: includeArchived === 'true' },
              async (id) =>
                (await authorizedAgentTree(tx, workspace, scopes, id)) !== null
            );
          }
        )
      );
      return (
        result ?? reply.code(404).send({ message: 'Agent access unavailable.' })
      );
    }
  );

  instance.patch(
    '/workspaces/:workspaceId/nodes/:nodeId/records',
    { schema },
    (request, reply) =>
      answerAgentInput(reply, async () => {
        const { workspaceId, nodeId } = request.params;
        const { authorization } = request.headers;
        const result = await inTurnOfKey(authorization, () =>
          withAgentKey(
            authorization,
            workspaceId,
            async (tx, workspace, scopes, keyId) => {
              const input = parseAgentInput(recordsSchema, request.body, '');
              const tree = await authorizedAgentTree(
                tx,
                workspace,
                scopes,
                nodeId,
                true
              );
              const parent = tree && mapNode(tree.at(-1)!);
              if (!tree || parent?.type !== 'database') return null;
              const changed = await changeAgentRecords(
                tx,
                workspace,
                tree,
                buildAgentRecordUpdates(parent.fields, input.records)
              );
              if (changed.updates.length > 0)
                await recordAgentEvent(
                  tx,
                  keyId,
                  workspace.id,
                  workspace.user.accountId,
                  'records.update'
                );
              return changed;
            }
          )
        );
        if (!result) return reply.code(403).send(denied);
        result.updates.forEach(publishNodeUpdate);
        return { records: result.outcomes };
      })
  );

  instance.get(
    '/workspaces/:workspaceId/nodes/:nodeId/views',
    { schema },
    async (request, reply) => {
      const { workspaceId, nodeId } = request.params;
      const result = await withAgentKey(
        request.headers.authorization,
        workspaceId,
        async (tx, workspace, scopes) => {
          const tree = await authorizedAgentTree(tx, workspace, scopes, nodeId);
          if (tree?.at(-1)?.type !== 'database') return null;
          return (
            (await listViews(tx, workspace, nodeId))
              // The view of one block on a page is not a tab of the database.
              .filter((view) => !view.inline)
              .map((view) => ({
                id: view.id,
                name: view.name,
                layout: getDatabaseViewLayout(view),
              }))
          );
        }
      );
      return result
        ? { views: result }
        : reply.code(404).send({ message: 'Agent access unavailable.' });
    }
  );

  instance.post(
    '/workspaces/:workspaceId/nodes/:nodeId/views',
    { schema },
    (request, reply) =>
      answerAgentInput(reply, async () => {
        const { workspaceId, nodeId } = request.params;
        const result = await withAgentKey(
          request.headers.authorization,
          workspaceId,
          async (tx, workspace, scopes, keyId) => {
            const input = parseAgentInput(viewSchema, request.body, '');
            const tree = await authorizedAgentTree(
              tx,
              workspace,
              scopes,
              nodeId,
              true
            );
            const database = tree && mapNode(tree.at(-1)!);
            if (!tree || database?.type !== 'database') return null;
            const { fields, locked } = database as DatabaseNode;
            if (locked)
              throw new AgentInputError(
                'view',
                'The database is locked in the app. Ask for it to be unlocked'
              );
            const last = (await listViews(tx, workspace, nodeId)).at(-1);
            const attributes: DatabaseViewAttributes = buildAgentView({
              databaseId: nodeId,
              fields,
              index: generateFractionalIndex(last?.index ?? null, null),
              view: input.view,
            });
            const created = await createNode(
              tx,
              workspace,
              tree,
              IdType.DatabaseView,
              attributes
            );
            if (!created) return null;
            await recordAgentEvent(
              tx,
              keyId,
              workspace.id,
              workspace.user.accountId,
              'view.create'
            );
            return { created, attributes };
          }
        );
        if (!result) return reply.code(403).send(denied);
        publishNodeCreation(result.created);
        return reply.code(201).send({
          id: result.created.createdNode.id,
          name: result.attributes.name,
          layout: getDatabaseViewLayout(result.attributes),
        });
      })
  );
  done();
};
