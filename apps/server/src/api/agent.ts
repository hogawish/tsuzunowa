import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { sql } from 'kysely';
import { z } from 'zod/v4';

import {
  FileStatus,
  AccountStatus,
  clearCell,
  generateFractionalIndex,
  generateId,
  getNodeModel,
  IdType,
  richTextContentSchema,
  recordAttributesSchema,
  type Node,
  type RecordAttributes,
  type RichTextContent,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import {
  countOmittedBlocks,
  readableAgentBlocks,
} from '@colanode/server/lib/agent-bodies';
import {
  agentId,
  agentContextForKey,
  agentWorkspaceIds,
  lockAgentKey,
  authorizedAgentTree,
  readAgentCredential,
  recordAgentEvent,
  withAgentKey,
  refuseLockedPage,
} from '@colanode/server/lib/agent-keys';
import { isArchived } from '@colanode/server/lib/archive-filter';
import { persistDocumentUpdate } from '@colanode/server/lib/documents';
import { eventBus } from '@colanode/server/lib/event-bus';
import { authorizeFileRead } from '@colanode/server/lib/file-downloads';
import {
  fetchNodeUpdates,
  mapNode,
  persistNodeUpdate,
  publishNodeUpdate,
} from '@colanode/server/lib/nodes';
import { isDeviceApiRateLimited } from '@colanode/server/lib/rate-limits';
import {
  answerRollups,
  readResults,
} from '@colanode/server/lib/record-results';
import { currentKeyUse } from '@colanode/server/lib/request-address';
import { setFileHeaders } from '@colanode/server/lib/storage/file-response';
import { sendReadFailure } from '@colanode/server/lib/storage/read-failure';
import {
  readStoredFile,
  storedFileColumns,
} from '@colanode/server/lib/storage/stored-files';

const workspaceParams = z.object({ workspaceId: agentId });
const nodeParams = workspaceParams.extend({ nodeId: agentId });
const cursor = z.object({ after: agentId.optional() });
const unavailable = { message: 'Agent key or target is unavailable.' };
const visibleTypes = [
  'space',
  'page',
  'folder',
  'database',
  'record',
  'file',
] as const;

const isLocked = (node: Node) =>
  (node.type === 'page' || node.type === 'database') && !!node.locked;

export const agentRoutes: FastifyPluginCallbackZod = (instance, _, done) => {
  instance.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (await isDeviceApiRateLimited('agent-ip:' + request.ip))
      return reply.code(429).send({ message: 'Too many Agent API requests.' });
  });

  instance.get('/session', async (request, reply) => {
    const credential = readAgentCredential(request.headers.authorization);
    if (!credential) return reply.code(403).send(unavailable);
    const result = await database.transaction().execute(async (tx) => {
      const key = await lockAgentKey(tx, credential);
      if (!key) return null;
      let workspace = null;
      for (const id of agentWorkspaceIds(key)) {
        workspace = await agentContextForKey(tx, key, id);
        if (workspace) break;
      }
      if (!workspace) {
        if (!key.allow_workspace_creation) return null;
        const account = await tx
          .selectFrom('accounts')
          .select('id')
          .where('id', '=', key.account_id)
          .where('status', '=', AccountStatus.Active)
          .forShare()
          .executeTakeFirst();
        if (!account) return null;
      }
      await tx
        .updateTable('agent_keys')
        .set(currentKeyUse())
        .where('id', '=', key.id)
        .execute();
      await recordAgentEvent(
        tx,
        key.id,
        workspace?.id ?? null,
        key.account_id,
        'request.completed'
      );
      return {
        keyId: key.id,
        workspaceId: workspace?.id ?? null,
        accountId: key.account_id,
        userId: workspace?.user.id ?? null,
      };
    });
    return result ?? reply.code(403).send(unavailable);
  });

  instance.get(
    '/workspaces/:workspaceId/spaces',
    { schema: { params: workspaceParams } },
    async (request, reply) => {
      const result = await withAgentKey(
        request.headers.authorization,
        request.params.workspaceId,
        async (tx, workspace, scopes) => {
          const spaces = [];
          for (const spaceId of Object.keys(scopes)) {
            const tree = await authorizedAgentTree(
              tx,
              workspace,
              scopes,
              spaceId
            );
            if (tree?.length === 1) {
              const root = mapNode(tree[0]!);
              if (root.type === 'space')
                spaces.push({ id: root.id, type: root.type, name: root.name });
            }
          }
          return spaces;
        }
      );
      return result ?? reply.code(403).send(unavailable);
    }
  );

  instance.get(
    '/workspaces/:workspaceId/nodes/:nodeId',
    { schema: { params: nodeParams } },
    async (request, reply) => {
      const result = await withAgentKey(
        request.headers.authorization,
        request.params.workspaceId,
        async (tx, workspace, scopes) => {
          const tree = await authorizedAgentTree(
            tx,
            workspace,
            scopes,
            request.params.nodeId
          );
          if (!tree) return null;
          const node = mapNode(tree.at(-1)!);
          if (!visibleTypes.some((type) => type === node.type)) return null;
          const parentRow = tree.at(-2);
          const parent = parentRow && mapNode(parentRow);
          const holder =
            node.type === 'database'
              ? node
              : node.type === 'record' && parent?.type === 'database'
                ? parent
                : null;
          const read =
            holder &&
            (await readResults(
              tx,
              holder,
              node.type === 'record' ? [node] : [],
              async (id) =>
                (await authorizedAgentTree(tx, workspace, scopes, id)) !== null
            ));
          return {
            id: node.id,
            type: node.type,
            parentId: node.parentId,
            rootId: tree[0]!.id,
            name: 'name' in node ? node.name : null,
            revision: tree.at(-1)!.revision,
            ...(isLocked(node) ? { locked: true } : {}),
            ...(node.type === 'record'
              ? {
                  databaseId: node.databaseId,
                  fields: node.fields,
                  ...(read && { rollups: answerRollups(read, node.id) }),
                }
              : {}),
            ...(node.type === 'database' ? { fields: read!.fields } : {}),
            ...(node.type === 'file'
              ? {
                  size: node.size,
                  mimeType: node.mimeType,
                  status: node.status,
                  ...(node.uploadSha256 ? { sha256: node.uploadSha256 } : {}),
                }
              : {}),
          };
        }
      );
      return result ?? reply.code(404).send(unavailable);
    }
  );

  instance.get(
    '/workspaces/:workspaceId/nodes/:nodeId/children',
    {
      schema: {
        params: nodeParams,
        querystring: cursor.extend({
          includeArchived: z.enum(['true', 'false']).optional(),
        }),
      },
    },
    async (request, reply) => {
      const result = await withAgentKey(
        request.headers.authorization,
        request.params.workspaceId,
        async (tx, workspace, scopes) => {
          const tree = await authorizedAgentTree(
            tx,
            workspace,
            scopes,
            request.params.nodeId
          );
          if (!tree) return null;
          const parent = tree.at(-1)!;
          const parentArchived = await tx
            .selectNoFrom(isArchived(sql`${parent.id}::varchar`).as('value'))
            .executeTakeFirstOrThrow();
          const rows = await tx
            .selectFrom('nodes')
            .selectAll()
            .select(isArchived(sql.ref('nodes.id')).as('archived'))
            .where('workspace_id', '=', workspace.id)
            .where('parent_id', '=', parent.id)
            .$if(
              // Whoever asks inside an archive knows where they are.
              request.query.includeArchived !== 'true' && !parentArchived.value,
              (query) =>
                query.where((eb) => eb.not(isArchived(sql.ref('nodes.id'))))
            )
            .where('root_id', '=', tree[0]!.id)
            .where('type', 'in', [...visibleTypes])
            .where('id', '>', request.query.after ?? '')
            .orderBy('id')
            .limit(101)
            .forShare()
            .execute();
          const items = [];
          for (const row of rows.slice(0, 100)) {
            const child = await authorizedAgentTree(
              tx,
              workspace,
              scopes,
              row.id
            );
            if (!child) continue;
            const node = mapNode(row);
            items.push({
              id: node.id,
              type: node.type,
              name: 'name' in node ? node.name : null,
              ...(row.archived ? { archived: true } : {}),
              ...(isLocked(node) ? { locked: true } : {}),
            });
          }
          return {
            items,
            nextCursor: rows.length > 100 ? (items.at(-1)?.id ?? null) : null,
          };
        }
      );
      return result ?? reply.code(404).send(unavailable);
    }
  );

  instance.get(
    '/workspaces/:workspaceId/nodes/:nodeId/body',
    { schema: { params: nodeParams } },
    async (request, reply) => {
      const result = await withAgentKey(
        request.headers.authorization,
        request.params.workspaceId,
        async (tx, workspace, scopes) => {
          const tree = await authorizedAgentTree(
            tx,
            workspace,
            scopes,
            request.params.nodeId
          );
          const leaf = tree?.at(-1);
          if (!leaf || (leaf.type !== 'page' && leaf.type !== 'record'))
            return null;
          const doc = await tx
            .selectFrom('documents')
            .select(['content', 'revision'])
            .where('workspace_id', '=', workspace.id)
            .where('id', '=', leaf.id)
            .executeTakeFirst();
          const content = doc
            ? richTextContentSchema.safeParse(doc.content)
            : null;
          if (content && !content.success) return null;
          const blocks = content?.data
            ? await readableAgentBlocks(
                tx,
                workspace,
                scopes,
                leaf,
                content.data
              )
            : [];
          return {
            id: leaf.id,
            revision: doc?.revision ?? null,
            ...(isLocked(mapNode(leaf)) ? { locked: true } : {}),
            content: content?.data
              ? {
                  type: 'rich_text',
                  blocks: Object.fromEntries(
                    blocks.map((block) => [block.id, block])
                  ),
                }
              : null,
            // Links to pages and other nodes that this key is not shown.
            omittedBlocks: content?.data
              ? countOmittedBlocks(leaf.id, content.data, blocks)
              : 0,
          };
        }
      );
      return result ?? reply.code(404).send(unavailable);
    }
  );

  instance.post(
    '/workspaces/:workspaceId/nodes/:nodeId/body/append',
    {
      schema: {
        params: nodeParams,
        body: z.object({
          expectedRevision: z.string().regex(/^\d+$/).nullable(),
          text: z.string().min(1).max(100_000),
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
          if (!tree) return null;
          const leaf = tree.at(-1)!;
          if (leaf.type !== 'page' && leaf.type !== 'record') return null;
          refuseLockedPage(leaf);
          const node = mapNode(leaf);
          const model = getNodeModel(leaf.type);
          if (
            !model.canUpdateDocument({
              user: { ...workspace.user, workspaceId: workspace.id },
              node,
              tree: tree.map(mapNode),
            })
          )
            return null;
          const doc = await tx
            .selectFrom('documents')
            .select('revision')
            .where('workspace_id', '=', workspace.id)
            .where('id', '=', leaf.id)
            .forUpdate()
            .executeTakeFirst();
          if ((doc?.revision ?? null) !== request.body.expectedRevision)
            return 'conflict' as const;
          const updates = await tx
            .selectFrom('document_updates')
            .select(['data'])
            .where('workspace_id', '=', workspace.id)
            .where('document_id', '=', leaf.id)
            .orderBy('revision')
            .execute();
          const ydoc = new YDoc(
            updates.map((row) => row.data),
            leaf.id
          );
          const current = doc
            ? richTextContentSchema.safeParse(ydoc.getObject())
            : null;
          if (current && !current.success) return null;
          const content: RichTextContent = current?.data ?? {
            type: 'rich_text',
            blocks: {},
          };
          const last = Object.values(content.blocks)
            .filter((block) => block.parentId === leaf.id)
            .map((block) => block.index)
            .sort()
            .at(-1);
          const id = generateId(IdType.Block);
          content.blocks[id] = {
            id,
            parentId: leaf.id,
            type: 'paragraph',
            index: generateFractionalIndex(last),
            content: [{ type: 'text', text: request.body.text }],
          };
          const delta = ydoc.update(richTextContentSchema, content);
          if (!delta) return null;
          const saved = await persistDocumentUpdate(
            tx,
            {
              documentId: leaf.id,
              workspaceId: workspace.id,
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
            'body.append'
          );
          return {
            revision: saved.updatedDocument.revision,
            rootId: tree[0]!.id,
          };
        }
      );
      if (result === 'conflict')
        return reply.code(409).send({ message: 'Document revision changed.' });
      if (!result) return reply.code(403).send(unavailable);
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

  instance.patch(
    '/workspaces/:workspaceId/nodes/:nodeId/record',
    {
      schema: {
        params: nodeParams,
        body: z.object({
          expectedRevision: z.string().regex(/^\d+$/),
          name: z.string().max(2000).optional(),
          fields: z
            .record(agentId, z.string().max(100_000).nullable())
            .default({}),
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
          if (!tree) return null;
          const leaf = tree.at(-1)!;
          const record = mapNode(leaf);
          const parent = tree.at(-2) && mapNode(tree.at(-2)!);
          if (record.type !== 'record' || parent?.type !== 'database')
            return null;
          if (
            !getNodeModel('record').canUpdateAttributes({
              user: { ...workspace.user, workspaceId: workspace.id },
              tree: tree.map(mapNode),
              node: record,
              attributes: record,
            })
          )
            return null;
          if (leaf.revision !== request.body.expectedRevision)
            return 'conflict' as const;
          const fields = { ...record.fields };
          for (const [id, value] of Object.entries(request.body.fields)) {
            if (parent.fields[id]?.type !== 'text') return null;
            if (value === null) clearCell(fields, id, parent.fields[id]);
            else fields[id] = { type: 'text', value };
          }
          const ydoc = new YDoc(
            (await fetchNodeUpdates(leaf.id, tx)).map(({ data }) => data)
          );
          const current = ydoc.getObject<RecordAttributes>();
          const update = ydoc.update(recordAttributesSchema, {
            ...current,
            name: request.body.name ?? current.name,
            fields,
          });
          if (!update) return { updated: null, revision: leaf.revision };
          const updated = await persistNodeUpdate(
            tx,
            leaf,
            workspace.user.id,
            ydoc.getObject<RecordAttributes>(),
            update
          );
          await recordAgentEvent(
            tx,
            keyId,
            workspace.id,
            workspace.user.accountId,
            'record.update'
          );
          return { updated, revision: updated.updatedNode.revision };
        }
      );
      if (result === 'conflict')
        return reply.code(409).send({ message: 'Record revision changed.' });
      if (!result) return reply.code(403).send(unavailable);
      if (result.updated) publishNodeUpdate(result.updated);
      return { revision: result.revision };
    }
  );

  instance.post(
    '/workspaces/:workspaceId/search',
    {
      schema: {
        params: workspaceParams,
        body: z.object({
          q: z.string().trim().min(2).max(120),
          after: agentId.optional(),
          includeArchived: z.boolean().default(false),
        }),
      },
    },
    async (request, reply) => {
      const result = await withAgentKey(
        request.headers.authorization,
        request.params.workspaceId,
        async (tx, workspace, scopes) => {
          const roots = [];
          for (const spaceId of Object.keys(scopes)) {
            if (
              (await authorizedAgentTree(tx, workspace, scopes, spaceId))
                ?.length === 1
            )
              roots.push(spaceId);
          }
          await sql`set local statement_timeout = '2s'`.execute(tx);
          const { rows } = await sql<{
            id: string;
            name: string | null;
            type: 'page' | 'record';
          }>`
        with recursive scoped(id, type) as (
          select n.id, n.type from nodes n
          where n.workspace_id = ${workspace.id} and n.id = any(${roots}::varchar[])
          union
          select n.id, n.type from nodes n join scoped s on n.parent_id = s.id
          where n.workspace_id = ${workspace.id} and n.type in ('page','folder','database','record')
        )
        select n.id, n.type, n.attributes->>'name' as name
        from scoped s join nodes n on n.id = s.id
        left join documents d on d.id = n.id and d.workspace_id = n.workspace_id
        where n.id > ${request.body.after ?? ''} and n.type in ('page','record')
          and (${request.body.includeArchived}::boolean or not ${isArchived(sql.ref('n.id'))})
          and (strpos(lower(coalesce(n.attributes->>'name','')), lower(${request.body.q})) > 0
            or exists (select 1 from public.tsuzunowa_body_search_lines(d.id, d.content) l
              where strpos(lower(l.line), lower(${request.body.q})) > 0))
        order by n.id limit 101
      `.execute(tx);
          const items = [];
          for (const row of rows.slice(0, 100)) {
            if (await authorizedAgentTree(tx, workspace, scopes, row.id))
              items.push(row);
          }
          return {
            items,
            nextCursor: rows.length > 100 ? (items.at(-1)?.id ?? null) : null,
          };
        }
      );
      return result ?? reply.code(403).send(unavailable);
    }
  );

  instance.get(
    '/workspaces/:workspaceId/files/:nodeId',
    { schema: { params: nodeParams } },
    async (request, reply) => {
      const stored = await withAgentKey(
        request.headers.authorization,
        request.params.workspaceId,
        async (tx, workspace, scopes) => {
          const tree = await authorizedAgentTree(
            tx,
            workspace,
            scopes,
            request.params.nodeId
          );
          const file = tree && mapNode(tree.at(-1)!);
          if (!file || file.type !== 'file' || file.status !== FileStatus.Ready)
            return null;
          const upload = await tx
            .selectFrom('uploads')
            .select([
              ...storedFileColumns,
              'uploaded_at',
              'created_by',
              'mime_type',
            ])
            .where('file_id', '=', file.id)
            .where('workspace_id', '=', workspace.id)
            .where('version_id', '=', file.version)
            .executeTakeFirst();
          return upload?.uploaded_at
            ? {
                upload,
                name: file.name,
                tree: tree.map(mapNode),
                reader: workspace.user,
              }
            : null;
        }
      );
      if (!stored) return reply.code(404).send(unavailable);
      try {
        // What a key reads leaves the app, so pictures are no exception.
        const access = await authorizeFileRead(stored, 'agent');
        const download = await readStoredFile(stored.upload, access);
        // An agent reads the bytes, so no type is passed on.
        setFileHeaders(reply, { name: stored.name });
        return reply.send(download.stream);
      } catch (error) {
        return sendReadFailure(request, reply, error, unavailable);
      }
    }
  );

  done();
};
