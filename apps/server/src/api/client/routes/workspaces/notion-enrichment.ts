import { isDeepStrictEqual } from 'node:util';

import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { sql } from 'kysely';
import { z } from 'zod/v4';

import {
  ApiErrorCode,
  UserStatus,
  fieldAttributesSchema,
  generateFractionalIndex,
  getNodeModel,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { fetchNodeTree, mapNode, updateNode } from '@colanode/server/lib/nodes';
import type { WorkspaceContext } from '@colanode/server/types/api';

import { editableRecord } from './records';

const id = z.string().regex(/^[a-z0-9]{28}$/);
const params = z.object({ workspaceId: id, databaseId: id });
const unavailable = {
  code: ApiErrorCode.NotFound,
  message: 'Editable database is unavailable.',
};
const conflict = {
  code: ApiErrorCode.BadRequest,
  message: 'Destination changed or is already in use.',
};

// A text column the ZIP import guessed may become one of these. Each one
// stores its value in its own shape, so the column has to be empty first;
// the route below proves that from the records themselves. The computed
// types (created_at, updated_at, created_by, updated_by) are left out on
// purpose: they read the row's own history, not the column, so a Notion
// timestamp moved into one would read as the day of the import. Relation
// and rollup are left out because they need a second database named.
const retypable = new Set([
  'boolean',
  'date',
  'email',
  'multi_select',
  'number',
  'phone',
  'select',
  'url',
]);

// Field IDs that at least one record in this database carries a value for.
async function fieldsInUse(workspaceId: string, databaseId: string) {
  const { rows } = await sql<{ key: string }>`
    SELECT DISTINCT key
    FROM nodes,
      LATERAL jsonb_object_keys(
        COALESCE(attributes -> 'fields', '{}'::jsonb)
      ) AS key
    WHERE workspace_id = ${workspaceId}
      AND type = 'record'
      AND (
        parent_id = ${databaseId}
        OR attributes ->> 'databaseId' = ${databaseId}
      )
  `.execute(database);
  return rows.map((row) => row.key);
}

export async function editableDatabase(
  workspace: WorkspaceContext,
  databaseId: string
) {
  const rows = await fetchNodeTree(databaseId);
  if (rows.some((row) => row.workspace_id !== workspace.id)) return null;
  const tree = rows.map(mapNode);
  const node = tree.at(-1);
  if (node?.type !== 'database' || node.id !== databaseId || node.locked)
    return null;
  return getNodeModel('database').canUpdateAttributes({
    user: { ...workspace.user, workspaceId: workspace.id },
    tree,
    node,
    attributes: node,
  })
    ? node
    : null;
}

export const notionEnrichmentRoutes: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.addHook('onRequest', (_request, reply, next) => {
    reply.header('Cache-Control', 'private, no-store');
    next();
  });

  instance.get(
    '/:databaseId',
    { schema: { params } },
    async (request, reply) => {
      const {
        workspace,
        params: { databaseId },
      } = request;
      const node = await editableDatabase(workspace, databaseId);
      if (!node) return reply.code(404).send(unavailable);
      const views = await database
        .selectFrom('nodes')
        .select(['id', 'attributes'])
        .where('workspace_id', '=', workspace.id)
        .where('parent_id', '=', databaseId)
        .where('type', '=', 'database_view')
        .execute();
      return {
        id: node.id,
        parentId: node.parentId,
        fields: node.fields,
        usedFields: await fieldsInUse(workspace.id, databaseId),
        views,
      };
    }
  );

  instance.post(
    '/:databaseId/members',
    {
      schema: {
        params,
        body: z.object({ emails: z.array(z.email().max(254)).min(1).max(100) }),
      },
    },
    async (request, reply) => {
      const {
        workspace,
        params: { databaseId },
      } = request;
      if (!(await editableDatabase(workspace, databaseId)))
        return reply.code(404).send(unavailable);
      const emails = request.body.emails.map((email) =>
        email.trim().toLowerCase()
      );
      const rows = await database
        .selectFrom('users')
        .select(['id', 'email'])
        .where('workspace_id', '=', workspace.id)
        .where('status', '=', UserStatus.Active)
        .where('role', '!=', 'none')
        .where(sql<string>`lower(btrim(email))`, 'in', [...new Set(emails)])
        .execute();
      const matches = new Map<string, string | null>();
      for (const row of rows) {
        const email = row.email.trim().toLowerCase();
        matches.set(email, matches.has(email) ? null : row.id);
      }
      return { ids: emails.map((email) => matches.get(email) ?? null) };
    }
  );

  instance.put(
    '/:databaseId/fields/:fieldId',
    {
      schema: {
        params: params.extend({ fieldId: id }),
        body: z.object({ name: z.string().trim().min(1).max(250) }),
      },
    },
    async (request, reply) => {
      const {
        workspace,
        params: { databaseId, fieldId },
        body: { name },
      } = request;
      const node = await editableDatabase(workspace, databaseId);
      if (!node) return reply.code(404).send(unavailable);
      let unchanged = false;
      const saved = await updateNode({
        nodeId: databaseId,
        workspaceId: workspace.id,
        userId: workspace.user.id,
        updater: (current) => {
          unchanged = false;
          if (
            current.type !== 'database' ||
            current.parentId !== node.parentId ||
            current.publicationId ||
            current.locked
          )
            return null;
          const existing = current.fields[fieldId];
          unchanged =
            existing?.type === 'collaborator' && existing.name === name;
          if (
            existing ||
            Object.values(current.fields).some((field) => field.name === name)
          )
            return null;
          const last =
            Object.values(current.fields)
              .map((field) => field.index)
              .sort()
              .at(-1) ?? null;
          return {
            ...current,
            fields: {
              ...current.fields,
              [fieldId]: {
                id: fieldId,
                name,
                type: 'collaborator',
                index: generateFractionalIndex(last, null),
              },
            },
          };
        },
      });
      if (saved || unchanged) return reply.code(204).send();
      return reply.code(409).send(conflict);
    }
  );

  // Give a guessed text column the type Notion says it has. The column must
  // still be empty in every record: a value written as text cannot be read
  // back as a date or an option, and silently dropping it would lose what the
  // import carried. The caller sends the whole field, and only its type and
  // options may differ from what is stored.
  instance.put(
    '/:databaseId/fields/:fieldId/type',
    {
      schema: {
        params: params.extend({ fieldId: id }),
        body: fieldAttributesSchema,
      },
    },
    async (request, reply) => {
      const {
        workspace,
        params: { databaseId, fieldId },
        body: field,
      } = request;
      const node = await editableDatabase(workspace, databaseId);
      if (!node || field.id !== fieldId || !retypable.has(field.type))
        return reply.code(404).send(unavailable);
      const current = node.fields[fieldId];
      // The same write arriving twice has already been done, so it is not a
      // conflict. A run that stops partway is repeated from the start, and
      // the columns it already converted must not stop it.
      if (isDeepStrictEqual(current, field)) return reply.code(204).send();
      if (
        current?.type !== 'text' ||
        current.name !== field.name ||
        current.index !== field.index
      )
        return reply.code(409).send(conflict);
      if ((await fieldsInUse(workspace.id, databaseId)).includes(fieldId))
        return reply.code(409).send(conflict);
      let unchanged = false;
      const saved = await updateNode({
        nodeId: databaseId,
        workspaceId: workspace.id,
        userId: workspace.user.id,
        updater: (stored) => {
          unchanged = false;
          if (
            stored.type !== 'database' ||
            stored.parentId !== node.parentId ||
            stored.publicationId ||
            stored.locked
          )
            return null;
          const existing = stored.fields[fieldId];
          unchanged = isDeepStrictEqual(existing, field);
          if (unchanged) return null;
          if (
            existing?.type !== 'text' ||
            existing.name !== field.name ||
            existing.index !== field.index
          )
            return null;
          return {
            ...stored,
            fields: { ...stored.fields, [fieldId]: field },
          };
        },
      });
      if (saved || unchanged) return reply.code(204).send();
      return reply.code(409).send(conflict);
    }
  );

  instance.put(
    '/:databaseId/records/:recordId/fields/:fieldId',
    {
      schema: {
        params: params.extend({ recordId: id, fieldId: id }),
        body: z.object({ ids: z.array(id).min(1).max(100) }),
      },
    },
    async (request, reply) => {
      const {
        workspace,
        params: { databaseId, recordId, fieldId },
      } = request;
      const node = await editableDatabase(workspace, databaseId);
      const record = node && (await editableRecord(workspace, recordId));
      if (
        !node ||
        record?.parent.id !== databaseId ||
        node.fields[fieldId]?.type !== 'collaborator'
      )
        return reply.code(404).send(unavailable);
      const ids = [...new Set(request.body.ids)].sort();
      const members = await database
        .selectFrom('users')
        .select('id')
        .where('workspace_id', '=', workspace.id)
        .where('status', '=', UserStatus.Active)
        .where('role', '!=', 'none')
        .where('id', 'in', ids)
        .execute();
      if (members.length !== ids.length) return reply.code(409).send(conflict);
      let unchanged = false;
      const saved = await updateNode({
        nodeId: recordId,
        workspaceId: workspace.id,
        userId: workspace.user.id,
        updater: (current) => {
          unchanged = false;
          if (
            current.type !== 'record' ||
            current.publicationId ||
            current.databaseId !== databaseId ||
            current.parentId !== databaseId
          )
            return null;
          const existing = current.fields[fieldId];
          if (existing?.type === 'string_array')
            unchanged = isDeepStrictEqual(
              [...new Set(existing.value)].sort(),
              ids
            );
          if (
            existing &&
            !(existing.type === 'string_array' && existing.value.length === 0)
          )
            return null;
          return {
            ...current,
            fields: {
              ...current.fields,
              [fieldId]: {
                type: 'string_array',
                value: ids,
              },
            },
          };
        },
      });
      if (saved || unchanged) return reply.code(204).send();
      return reply.code(409).send(conflict);
    }
  );
  done();
};
