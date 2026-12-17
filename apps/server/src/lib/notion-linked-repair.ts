import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { sql, type Transaction } from 'kysely';

import {
  AccountStatus,
  generateFractionalIndex,
  getNodeModel,
  IdType,
  richTextContentSchema,
  SpecialId,
  UserStatus,
  WorkspaceStatus,
  type DatabaseViewAttributes,
  type NotionLinkedRepairInput,
  type NotionLinkedRepairResult,
  type WorkspaceRole,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { chatPolicyAllowsNode } from '@colanode/server/lib/chat-policy';
import { persistDocumentUpdate } from '@colanode/server/lib/documents';
import { eventBus } from '@colanode/server/lib/event-bus';
import { getUserSpaceGroupRoles } from '@colanode/server/lib/groups';
import {
  fetchNodeTree,
  mapNode,
  persistNodeCreation,
} from '@colanode/server/lib/nodes';
import type { AccountContext } from '@colanode/server/types/api';

export class LinkedRepairError extends Error {
  constructor(
    readonly status: 403 | 409,
    message: string
  ) {
    super(message);
  }
}

const unavailable = () =>
  new LinkedRepairError(
    403,
    'The page and source database must both be editable.'
  );
const conflict = (message: string) => new LinkedRepairError(409, message);
const hash = (input: unknown) =>
  createHash('sha256').update(JSON.stringify(input)).digest('hex');

export async function runLinkedRepair(
  workspaceId: string,
  account: AccountContext,
  candidate: NotionLinkedRepairInput,
  approval?: string
): Promise<NotionLinkedRepairResult> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const { result, roots } = await database
        .transaction()
        .setIsolationLevel(approval ? 'serializable' : 'repeatable read')
        .execute((trx) =>
          linkedRepair(trx, workspaceId, account, candidate, approval)
        );

      if (roots) {
        eventBus.publish({
          type: 'node.created',
          nodeId: result.viewId,
          rootId: roots.source,
          workspaceId,
        });
        eventBus.publish({
          type: 'document.updated',
          documentId: candidate.pageId,
          workspaceId,
        });
        eventBus.publish({
          type: 'document.update.created',
          documentId: candidate.pageId,
          rootId: roots.page,
          workspaceId,
        });
      }
      return result;
    } catch (error) {
      const code =
        error && typeof error === 'object' && 'code' in error
          ? error.code
          : undefined;
      if (
        approval &&
        (code === '40001' || code === '40P01' || code === '23505')
      ) {
        if (attempt < 2) continue;
        throw conflict(
          'The target is busy. Reopen the repair preview before trying again.'
        );
      }
      throw error;
    }
  }
  throw conflict(
    'The target is busy. Reopen the repair preview before trying again.'
  );
}

async function linkedRepair(
  trx: Transaction<DatabaseSchema>,
  workspaceId: string,
  account: AccountContext,
  candidate: NotionLinkedRepairInput,
  approval?: string
): Promise<{
  result: NotionLinkedRepairResult;
  roots?: { source: string; page: string };
}> {
  const lock = approval !== undefined;
  const membership = trx
    .selectFrom('users')
    .innerJoin('workspaces', 'workspaces.id', 'users.workspace_id')
    .innerJoin('accounts', 'accounts.id', 'users.account_id')
    .innerJoin('devices', 'devices.account_id', 'accounts.id')
    .select(['users.id', 'users.role'])
    .where('users.account_id', '=', account.id)
    .where('devices.id', '=', account.deviceId)
    .where('users.workspace_id', '=', workspaceId)
    .where('users.status', '=', UserStatus.Active)
    .where('users.role', '!=', 'none')
    .where('workspaces.status', '=', WorkspaceStatus.Active)
    .where('accounts.status', '=', AccountStatus.Active);
  const member = await (
    lock
      ? membership.forShare(['users', 'workspaces', 'accounts', 'devices'])
      : membership
  ).executeTakeFirst();
  if (!member) throw unavailable();

  const { pageId, blockId, oldCopyId, sourceDatabaseId } = candidate;
  const access = await trx
    .selectNoFrom([
      chatPolicyAllowsNode(pageId, workspaceId).as('page'),
      chatPolicyAllowsNode(sourceDatabaseId, workspaceId).as('source'),
    ])
    .executeTakeFirstOrThrow();
  if (!access.page || !access.source) throw unavailable();

  const pageTree = await fetchNodeTree(pageId, trx, lock);
  const sourceTree = await fetchNodeTree(sourceDatabaseId, trx, lock);
  const page = pageTree.at(-1);
  const source = sourceTree.at(-1);
  if (
    page?.id !== pageId ||
    page.attributes.type !== 'page' ||
    source?.id !== sourceDatabaseId ||
    source.attributes.type !== 'database' ||
    source.attributes.locked ||
    [...pageTree, ...sourceTree].some((row) => row.workspace_id !== workspaceId)
  )
    throw unavailable();
  const user = {
    id: member.id,
    role: member.role as WorkspaceRole,
    accountId: account.id,
    workspaceId,
    groupRoles: await getUserSpaceGroupRoles(workspaceId, member.id, trx, lock),
  };
  if (
    !getNodeModel('page').canUpdateDocument({
      user,
      tree: pageTree.map(mapNode),
      node: mapNode(page),
    }) ||
    !getNodeModel('database_view').canCreate({
      user,
      tree: sourceTree.map(mapNode),
      attributes: {
        type: 'database_view',
        name: candidate.name,
        parentId: source.id,
        layout: 'table',
        index: 'a0',
      },
    })
  )
    throw unavailable();

  if (source.id === oldCopyId)
    throw conflict(
      'Choose the original source database, separate from the inline copy.'
    );
  const copyQuery = trx
    .selectFrom('nodes')
    .select('id')
    .where('id', '=', oldCopyId)
    .where('workspace_id', '=', workspaceId)
    .where('parent_id', '=', pageId)
    .where('type', '=', 'database');
  if (!(await (lock ? copyQuery.forShare() : copyQuery).executeTakeFirst()))
    throw conflict(
      'The original inline database is no longer under the selected page.'
    );

  const document = await trx
    .selectFrom('documents')
    .select(['content', 'revision'])
    .where('id', '=', pageId)
    .where('workspace_id', '=', workspaceId)
    .executeTakeFirst();
  const content = richTextContentSchema.safeParse(document?.content);
  const block = content.data?.blocks[blockId];
  if (
    !document ||
    !content.success ||
    block?.id !== blockId ||
    block.type !== 'database' ||
    block.attrs?.id !== oldCopyId ||
    block.attrs.inline !== true
  ) {
    throw conflict('The selected inline block has changed.');
  }

  const rowIds = candidate.rows.map(({ id }) => id);
  const columnIds = candidate.columns.map(({ id }) => id);
  if (
    new Set(rowIds).size !== rowIds.length ||
    new Set(columnIds).size !== columnIds.length ||
    columnIds[0] !== SpecialId.Name
  )
    throw conflict(
      'Every row and column must be selected once. The name column must be first.'
    );

  const rowQuery = trx
    .selectFrom('nodes')
    .select(['id', 'revision', 'attributes'])
    .where('workspace_id', '=', workspaceId)
    .where('parent_id', '=', source.id)
    .where('type', '=', 'record')
    .where('id', 'in', rowIds);
  const rows = new Map(
    (await (lock ? rowQuery.forShare() : rowQuery).execute()).map((row) => [
      row.id,
      row,
    ])
  );
  for (const { id, name } of candidate.rows) {
    const row = rows.get(id);
    if (
      row?.attributes.type !== 'record' ||
      row.attributes.databaseId !== source.id ||
      (row.attributes.name ?? '') !== name
    )
      throw conflict('A selected record is missing, moved, or renamed.');
  }

  const fields: NonNullable<DatabaseViewAttributes['fields']> = {};
  let columnIndex: string | null = null;
  for (const column of candidate.columns) {
    if (column.id === SpecialId.Name) {
      if (column.name !== (source.attributes.nameField?.name ?? 'Name'))
        throw conflict('The name column was changed in the source database.');
    } else {
      const field = source.attributes.fields[column.id];
      if (!field || field.type !== column.type || field.name !== column.name)
        throw conflict(
          'A selected column is missing or changed in the source database.'
        );
    }
    columnIndex = generateFractionalIndex(columnIndex, null);
    fields[column.id] = {
      id: column.id,
      index: columnIndex,
      display: true,
      ...(column.id !== SpecialId.Name &&
        column.width != null && { width: column.width }),
    };
  }
  for (const id of Object.keys(source.attributes.fields))
    if (!fields[id]) fields[id] = { id, display: false };

  const viewId =
    hash(['notion-linked-repair-v1', workspaceId, pageId, blockId]).slice(
      0,
      26
    ) + IdType.DatabaseView;
  const existingQuery = trx
    .selectFrom('nodes')
    .selectAll()
    .where('id', '=', viewId);
  const existing = await (
    lock ? existingQuery.forShare() : existingQuery
  ).executeTakeFirst();
  const position = await trx
    .selectFrom('nodes')
    .select(sql<string | null>`attributes->>'index'`.as('index'))
    .where('workspace_id', '=', workspaceId)
    .where('parent_id', '=', source.id)
    .where('type', '=', 'database_view')
    .where('id', '!=', viewId)
    .orderBy(sql`(attributes->>'index') collate "C"`, 'desc')
    .executeTakeFirst();
  const view: DatabaseViewAttributes = {
    type: 'database_view',
    layout: 'table',
    parentId: source.id,
    name: candidate.name,
    index:
      existing?.attributes.type === 'database_view'
        ? existing.attributes.index
        : generateFractionalIndex(position?.index ?? null, null),
    fields,
    manualSort: true,
    manualRowOrder: rowIds,
    recordIds: rowIds,
    ...(candidate.columns[0]?.width != null && {
      nameWidth: candidate.columns[0].width,
    }),
  };
  const result = {
    documentRevision: document.revision,
    viewId,
    view,
    candidate,
  };

  if (existing || block.attrs.sourceDatabaseId || block.attrs.sourceViewId) {
    if (
      existing?.workspace_id === workspaceId &&
      existing.parent_id === source.id &&
      existing.root_id === source.root_id &&
      isDeepStrictEqual(existing.attributes, view) &&
      block.attrs.sourceDatabaseId === source.id &&
      block.attrs.sourceViewId === viewId
    ) {
      return { result: { ...result, status: 'already-applied' } };
    }
    throw conflict('The block or its repair view has changed.');
  }

  const expected = hash([
    workspaceId,
    member.id,
    document.revision,
    page.revision,
    oldCopyId,
    source.revision,
    rowIds.map((id) => rows.get(id)?.revision),
    candidate,
    view,
  ]);
  if (!approval)
    return { result: { ...result, status: 'ready', approval: expected } };
  if (approval !== expected)
    throw conflict('The preview is stale. Review the repair again.');

  const ydoc = new YDoc();
  const updates = await trx
    .selectFrom('document_updates')
    .select('data')
    .where('workspace_id', '=', workspaceId)
    .where('document_id', '=', pageId)
    .execute();
  for (const { data } of updates) ydoc.applyUpdate(data);
  if (
    !isDeepStrictEqual(
      richTextContentSchema.parse(ydoc.getObject()),
      content.data
    )
  )
    throw conflict('The stored page and its collaborative state do not match.');
  const updated = {
    ...content.data,
    blocks: {
      ...content.data.blocks,
      [blockId]: {
        ...block,
        attrs: {
          ...block.attrs,
          sourceDatabaseId: source.id,
          sourceViewId: viewId,
        },
      },
    },
  };
  const delta = ydoc.update(richTextContentSchema, updated);
  if (!delta) throw conflict('The selected block could not be updated.');
  const made = await persistNodeCreation(trx, {
    nodeId: viewId,
    rootId: source.root_id,
    workspaceId,
    userId: member.id,
    attributes: view,
  });
  if (!made) throw conflict('The repair view could not be saved.');
  const { updatedDocument } = await persistDocumentUpdate(
    trx,
    {
      documentId: pageId,
      rootId: page.root_id,
      workspaceId,
      userId: member.id,
      expectedRevision: document.revision,
    },
    delta,
    ydoc.getObject()
  );
  return {
    roots: { source: source.root_id, page: page.root_id },
    result: {
      ...result,
      status: 'applied',
      documentRevision: updatedDocument.revision,
    },
  };
}
