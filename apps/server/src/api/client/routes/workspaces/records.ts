import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod/v4';

import { ApiErrorCode, getNodeModel } from '@colanode/core';
import { fetchNodeTree, mapNode, updateNode } from '@colanode/server/lib/nodes';
import type { WorkspaceContext } from '@colanode/server/types/api';

const id = z.string().regex(/^[a-z0-9]{28}$/);
const params = z.object({ workspaceId: id, recordId: id });
const values = z.object({
  name: z.string().max(2000),
  fields: z.record(id, z.string().max(100_000).nullable()),
});

export async function editableRecord(workspace: WorkspaceContext, recordId: string) {
  const rows = await fetchNodeTree(recordId);
  if (rows.some((row) => row.workspace_id !== workspace.id)) return null;
  const tree = rows.map(mapNode);
  const record = tree.at(-1);
  const parent = tree.at(-2);
  if (
    record?.type !== 'record' ||
    record.id !== recordId ||
    parent?.type !== 'database' ||
    record.databaseId !== parent.id ||
    record.parentId !== parent.id
  )
    return null;
  return getNodeModel('record').canUpdateAttributes({
    user: { ...workspace.user, workspaceId: workspace.id },
    tree,
    node: record,
    attributes: record,
  })
    ? { record, parent }
    : null;
}

const unavailable = {
  code: ApiErrorCode.NotFound,
  message: 'Editable record is unavailable.',
};

export const recordRoutes: FastifyPluginCallbackZod = (instance, _, done) => {
  instance.addHook('onRequest', (_request, reply, next) => {
    reply.header('Cache-Control', 'private, no-store');
    next();
  });
  instance.get('/:recordId', { schema: { params } }, async (request, reply) => {
    const result = await editableRecord(
      request.workspace,
      request.params.recordId
    );
    if (!result) return reply.code(404).send(unavailable);
    const { record } = result;
    return {
      id: record.id,
      databaseId: record.databaseId,
      name: record.name,
      fields: record.fields,
    };
  });
  instance.patch(
    '/:recordId',
    {
      schema: {
        params,
        body: z.object({ databaseId: id, expected: values, next: values }),
      },
    },
    async (request, reply) => {
      const {
        workspace,
        params: { recordId },
        body: { databaseId, expected, next },
      } = request;
      const result = await editableRecord(workspace, recordId);
      if (!result || result.parent.id !== databaseId)
        return reply.code(404).send(unavailable);
      const keys = Object.keys(next.fields);
      if (
        keys.length !== Object.keys(expected.fields).length ||
        keys.some(
          (key) =>
            !Object.hasOwn(expected.fields, key) ||
            result.parent.fields[key]?.type !== 'text'
        )
      ) {
        return reply.code(400).send({
          code: ApiErrorCode.BadRequest,
          message:
            'Choose existing text fields and supply matching preconditions.',
        });
      }
      let alreadySaved = false;
      const saved = await updateNode({
        nodeId: recordId,
        workspaceId: workspace.id,
        userId: workspace.user.id,
        updater: (current) => {
          if (
            current.type !== 'record' ||
            current.publicationId ||
            current.parentId !== databaseId ||
            current.databaseId !== databaseId
          )
            return null;
          const matches = (input: z.infer<typeof values>) =>
            current.name === input.name &&
            keys.every((key) => {
              const field = current.fields[key];
              return field
                ? field.type === 'text' && field.value === input.fields[key]
                : input.fields[key] === null;
            });
          alreadySaved = matches(next);
          if (alreadySaved || !matches(expected)) return null;
          const fields = { ...current.fields };
          for (const key of keys) {
            const value = next.fields[key];
            if (typeof value === 'string')
              fields[key] = { type: 'text', value };
            else delete fields[key];
          }
          return { ...current, name: next.name, fields };
        },
      });
      if (saved || alreadySaved) return reply.code(204).send();
      return reply.code(409).send({
        code: ApiErrorCode.BadRequest,
        message: 'Record changed since the last verified state.',
      });
    }
  );
  done();
};
