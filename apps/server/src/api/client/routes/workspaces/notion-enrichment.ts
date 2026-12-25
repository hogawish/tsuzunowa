import { isDeepStrictEqual } from 'node:util';

import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { sql } from 'kysely';
import { z } from 'zod/v4';

import {
  ApiErrorCode,
  UserStatus,
  canSeeEmailAddresses,
  fieldAttributesSchema,
  generateFractionalIndex,
  getNodeModel,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { fetchNodeTree, mapNode, updateNode } from '@colanode/server/lib/nodes';
import {
  addNotionTypedCopy,
  enrichmentRecordScope,
  enrichmentValueSet,
} from '@colanode/server/lib/notion-enrichment-typed-copy';
import { NotionRepairError } from '@colanode/server/lib/notion-repair-context';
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

// Field IDs that at least one record in this database carries a value for.
// A key alone is not a value: the import writes a blank into every column it
// found empty, so the entry itself is read, not just its presence.
async function fieldsInUse(workspaceId: string, databaseId: string) {
  const { rows } = await sql<{ key: string }>`
    SELECT DISTINCT entry.key
    FROM nodes,
      LATERAL jsonb_each(
        COALESCE(attributes -> 'fields', '{}'::jsonb)
      ) AS entry
    WHERE workspace_id = ${workspaceId}
      AND type = 'record'
      AND ${enrichmentRecordScope(databaseId)}
      AND ${enrichmentValueSet(sql`entry.value`)}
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
    {
      schema: {
        params,
        querystring: z.object({
          includeUsage: z.enum(['true', 'false']).optional(),
        }),
      },
    },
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
        ...(request.query.includeUsage !== 'false' && {
          usedFields: await fieldsInUse(workspace.id, databaseId),
        }),
        supportsTextCompanions: true,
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
        // An answer would tell whose address it is.
        .$if(!canSeeEmailAddresses(workspace.user.role), (query) =>
          query.where('id', '=', workspace.user.id)
        )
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

  // Preserve the ZIP text column and add a separate typed definition.
  instance.put(
    '/:databaseId/fields/:fieldId/typed-copy',
    {
      schema: {
        params: params.extend({ fieldId: id }),
        body: z.object({
          sourceName: z.string().min(1).max(250),
          sourceField: fieldAttributesSchema,
          field: fieldAttributesSchema,
        }),
      },
    },
    async (request, reply) => {
      const {
        workspace,
        params: { databaseId, fieldId },
        body,
      } = request;
      if (body.field.id !== fieldId) return reply.code(409).send(conflict);
      try {
        await addNotionTypedCopy(
          workspace.id,
          request.account,
          databaseId,
          body.sourceName,
          body.sourceField,
          body.field
        );
        return reply.code(204).send();
      } catch (error) {
        if (error instanceof NotionRepairError)
          return reply
            .code(error.status)
            .send(
              error.status === 403
                ? { ...unavailable, code: ApiErrorCode.Forbidden }
                : conflict
            );
        throw error;
      }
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
