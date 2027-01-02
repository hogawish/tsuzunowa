import type { Transaction } from 'kysely';
import { sql } from 'kysely';

import {
  clearCell,
  extractNodeRole,
  getNodeModel,
  hasNodeRole,
  sharedRecordFieldValueTypes,
  type FieldValue,
  type RichTextContent,
  WorkspaceStatus,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { config } from '@colanode/server/lib/config';
import { persistDocumentUpdate } from '@colanode/server/lib/documents';
import { eventBus } from '@colanode/server/lib/event-bus';
import { getUserGrantRoles } from '@colanode/server/lib/groups';
import {
  fetchNodeTree,
  fetchNodeUpdates,
  mapNode,
  persistNodeUpdate,
  persistNodeCreation,
  publishNodeCreation,
  publishNodeUpdate,
} from '@colanode/server/lib/nodes';
import { readRepairUser } from '@colanode/server/lib/notion-repair-context';
import { mergeSharedPageBody } from '@colanode/server/lib/page-shares';
import {
  isSharedReferenceField,
  readReferenceChoices,
} from '@colanode/server/lib/partial-share-references';
import { readPartialSyncScope } from '@colanode/server/lib/partial-sync';
import type { AccountContext } from '@colanode/server/types/api';

type Scope = {
  workspaceId: string;
  account: AccountContext;
  rootId: string;
  nodeId: string;
};
const editableTypes = new Set([
  'space',
  'page',
  'folder',
  'database',
  'record',
]);

const commitShareEdit = async <T>(
  write: (trx: Transaction<DatabaseSchema>) => Promise<T>
) => {
  try {
    return await database.transaction().execute(write);
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message === 'Failed to update document' ||
        ('code' in error && (error.code === '40001' || error.code === '40P01')))
    )
      return 'conflict' as const;
    throw error;
  }
};

const lockEditableTree = async (
  trx: Transaction<DatabaseSchema>,
  scope: Scope,
  writeRecord = false
) => {
  if (!config.partialPageSync) return null;
  const { workspaceId, account, rootId, nodeId } = scope;
  const actor = await readRepairUser(trx, workspaceId, account, true);
  if (!actor) return null;
  // Moves and archive writes take an exclusive lock on this same Space row.
  const space = await trx
    .selectFrom('node_paths')
    .select('ancestor_id')
    .where('workspace_id', '=', workspaceId)
    .where('ancestor_id', '=', rootId)
    .where('descendant_id', '=', rootId)
    .forShare()
    .executeTakeFirst();
  if (!space) return null;
  if (writeRecord) {
    const row = await trx
      .selectFrom('nodes')
      .select('id')
      .where('id', '=', nodeId)
      .where('workspace_id', '=', workspaceId)
      .where('root_id', '=', rootId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!row) return null;
  }
  const path = await fetchNodeTree(nodeId, trx, true);
  if (
    path[0]?.id !== rootId ||
    path[0].type !== 'space' ||
    path.at(-1)?.id !== nodeId ||
    path.some(
      (node, index) =>
        node.workspace_id !== workspaceId ||
        node.root_id !== rootId ||
        node.parent_id !== (path[index - 1]?.id ?? null) ||
        !editableTypes.has(node.type) ||
        ('publicationId' in node.attributes && node.attributes.publicationId)
    )
  )
    return null;
  const archived = await trx
    .selectFrom('node_archives')
    .select('node_id')
    .where(
      'node_id',
      'in',
      path.map(({ id }) => id)
    )
    .where('archived_at', 'is not', null)
    .executeTakeFirst();
  if (archived) return null;
  const roles = await getUserGrantRoles(
    workspaceId,
    actor.id,
    trx,
    true,
    rootId
  );
  const role = extractNodeRole(path.map(mapNode), actor.id, roles);
  if (!role || !hasNodeRole(role, 'editor')) return null;
  return { path, actor };
};

export const createPartialChild = async (
  scope: Scope,
  input: {
    id: string;
    kind: 'page' | 'record';
    name: string;
  }
) => {
  const result = await commitShareEdit(async (trx) => {
    const access = await lockEditableTree(trx, scope);
    const parent = access?.path.at(-1);
    // A row is as closed as the database it is in.
    const closing =
      parent?.type === 'record'
        ? access?.path.slice(-2)
        : access?.path.slice(-1);
    if (
      !access ||
      !parent ||
      closing?.some(
        ({ attributes }) => 'locked' in attributes && attributes.locked
      )
    )
      return 'denied' as const;
    if (
      input.kind === 'record'
        ? parent.type !== 'database'
        : !['page', 'folder', 'record'].includes(parent.type)
    )
      return 'denied' as const;

    await sql`select pg_advisory_xact_lock(hashtextextended(${'partial-child/' + input.id}, 0))`.execute(
      trx
    );
    const existing = await trx
      .selectFrom('nodes')
      .select([
        'id',
        'workspace_id',
        'root_id',
        'parent_id',
        'type',
        'created_by',
      ])
      .where('id', '=', input.id)
      .executeTakeFirst();
    if (existing)
      return existing.workspace_id === scope.workspaceId &&
        existing.root_id === scope.rootId &&
        existing.parent_id === parent.id &&
        existing.type === input.kind &&
        existing.created_by === access.actor.id
        ? { id: existing.id, created: null }
        : ('conflict' as const);
    const deleted = await trx
      .selectFrom('node_tombstones')
      .select('id')
      .where('id', '=', input.id)
      .executeTakeFirst();
    if (deleted) return 'conflict' as const;
    const common = { name: input.name, parentId: parent.id };
    const created = await persistNodeCreation(trx, {
      nodeId: input.id,
      rootId: scope.rootId,
      workspaceId: scope.workspaceId,
      userId: access.actor.id,
      attributes:
        input.kind === 'record'
          ? { ...common, type: 'record', databaseId: parent.id, fields: {} }
          : { ...common, type: 'page' },
    });
    if (!created) throw new Error('Could not create the shared child.');
    return { id: created.createdNode.id, created };
  });
  if (typeof result === 'string') return result;
  if (result.created) publishNodeCreation(result.created);
  return { id: result.id };
};

export const savePartialPageBody = async (
  scope: Scope,
  expectedRevision: string | null,
  next: RichTextContent,
  databaseId?: string
): Promise<{ revision: string; locked: boolean } | 'denied' | 'conflict'> => {
  const result = await commitShareEdit(async (trx) => {
    const access = await lockEditableTree(trx, scope);
    const subject = access?.path.at(-1)?.attributes;
    const parent = access?.path.at(-2);
    if (!access || !subject) return 'denied' as const;
    if (
      databaseId !== undefined
        ? subject.type !== 'record' ||
          subject.databaseId !== databaseId ||
          parent?.id !== databaseId ||
          parent.attributes.type !== 'database' ||
          !!parent.attributes.locked
        : subject.type !== 'page'
    )
      return 'denied' as const;
    // Written before the lock was known of, so it is kept. The screen learns
    // from the answer that it has to stop.
    const locked =
      (subject.type === 'page' || subject.type === 'record') &&
      !!subject.locked;
    const current = await trx
      .selectFrom('documents')
      .select('revision')
      .where('id', '=', scope.nodeId)
      .where('workspace_id', '=', scope.workspaceId)
      .forUpdate()
      .executeTakeFirst();
    if ((current?.revision ?? null) !== expectedRevision)
      return 'conflict' as const;
    const updates = await trx
      .selectFrom('document_updates')
      .select('data')
      .where('document_id', '=', scope.nodeId)
      .where('workspace_id', '=', scope.workspaceId)
      .orderBy('revision')
      .execute();
    const doc = new YDoc(
      updates.map(({ data }) => data),
      scope.nodeId
    );
    const content = mergeSharedPageBody(scope.nodeId, doc.getObject(), next);
    if (!content) return 'conflict' as const;
    const delta = doc.update(
      getNodeModel(databaseId === undefined ? 'page' : 'record')
        .documentSchema!,
      content
    );
    if (!delta)
      return current
        ? { revision: current.revision, locked, changed: false }
        : ('conflict' as const);
    const written = await persistDocumentUpdate(
      trx,
      {
        documentId: scope.nodeId,
        workspaceId: scope.workspaceId,
        rootId: scope.rootId,
        userId: access.actor.id,
        expectedRevision,
      },
      delta,
      doc.getObject()
    );
    return {
      revision: written.updatedDocument.revision,
      locked,
      changed: true,
    };
  });
  if (typeof result === 'string') return result;
  if (result.changed) {
    eventBus.publish({
      type: 'document.updated',
      documentId: scope.nodeId,
      workspaceId: scope.workspaceId,
    });
    eventBus.publish({
      type: 'document.update.created',
      documentId: scope.nodeId,
      workspaceId: scope.workspaceId,
      rootId: scope.rootId,
    });
  }
  return { revision: result.revision, locked: result.locked };
};

export const savePartialRecord = async (
  scope: Scope,
  input: {
    databaseId: string;
    expectedRevision: string;
    name?: string;
    fields: Record<string, FieldValue | null>;
  }
) => {
  const result = await commitShareEdit(async (trx) => {
    // Serialize conflicting writes, including writes through the normal editor.
    const access = await lockEditableTree(trx, scope, true);
    const target = access?.path.at(-1);
    const parent = access?.path.at(-2);
    if (
      !access ||
      target?.attributes.type !== 'record' ||
      parent?.attributes.type !== 'database' ||
      parent.attributes.locked ||
      parent.id !== input.databaseId ||
      target.attributes.databaseId !== parent.id
    )
      return 'denied' as const;
    const definitions = parent.attributes.fields;
    if (target.revision !== input.expectedRevision) {
      const current = target.attributes;
      const fields = Object.fromEntries(
        Object.keys(input.fields)
          .filter((id) => Object.hasOwn(definitions, id))
          .map((id) => [id, current.fields[id] ?? null])
      );
      return {
        current: { revision: target.revision, name: current.name, fields },
      };
    }
    const fields = { ...target.attributes.fields };
    const workspace = {
      id: scope.workspaceId,
      status: WorkspaceStatus.Active,
      user: access.actor,
    };
    const references = Object.keys(input.fields).some(
      (id) =>
        Object.hasOwn(definitions, id) &&
        isSharedReferenceField(definitions[id]!)
    );
    const partial = references
      ? await readPartialSyncScope(trx, workspace, scope.rootId)
      : null;
    for (const [id, value] of Object.entries(input.fields)) {
      if (!Object.hasOwn(definitions, id)) return 'invalid' as const;
      const definition = definitions[id]!;
      if (isSharedReferenceField(definition)) {
        const previous = fields[id];
        if (
          !partial ||
          (value && value.type !== 'string_array') ||
          (previous && previous.type !== 'string_array')
        )
          return 'invalid' as const;
        const old = previous?.value ?? [];
        const requested = new Set(value?.value ?? []);
        const choices = await readReferenceChoices(
          trx,
          workspace,
          partial,
          target,
          definitions,
          definition,
          { only: [...new Set([...old, ...requested])] }
        );
        const allowed = new Set(choices.map(({ id: choiceId }) => choiceId));
        const existing = new Set(old);
        if (
          [...requested].some(
            (choiceId) => !existing.has(choiceId) && !allowed.has(choiceId)
          )
        )
          return 'invalid' as const;
        const next = [
          ...old.filter(
            (choiceId) => !allowed.has(choiceId) || requested.has(choiceId)
          ),
          ...[...requested].filter((choiceId) => !existing.has(choiceId)),
        ];
        if (next.length) fields[id] = { type: 'string_array', value: next };
        else delete fields[id];
        continue;
      }
      if (
        !Object.hasOwn(sharedRecordFieldValueTypes, definition.type) ||
        (value && sharedRecordFieldValueTypes[definition.type] !== value.type)
      )
        return 'invalid' as const;
      if (
        definition.type === 'select' &&
        value?.type === 'string' &&
        !Object.hasOwn(definition.options ?? {}, value.value)
      )
        return 'invalid' as const;
      if (
        definition.type === 'multi_select' &&
        value?.type === 'string_array' &&
        value.value.some(
          (option) => !Object.hasOwn(definition.options ?? {}, option)
        )
      )
        return 'invalid' as const;
      if (value) fields[id] = value;
      else clearCell(fields, id, definition);
    }
    const updates = await fetchNodeUpdates(target.id, trx);
    const doc = new YDoc(updates.map(({ data }) => data));
    const next = {
      ...target.attributes,
      fields,
      ...(input.name !== undefined && { name: input.name }),
    };
    const delta = doc.update(getNodeModel('record').attributesSchema, next);
    if (!delta) return { revision: target.revision, written: null };
    const written = await persistNodeUpdate(
      trx,
      target,
      access.actor.id,
      doc.getObject(),
      delta
    );
    return { revision: written.updatedNode.revision, written };
  });
  if (typeof result !== 'string' && 'current' in result) return result;
  if (typeof result !== 'string' && result.written)
    publishNodeUpdate(result.written);
  return typeof result === 'string' ? result : { revision: result.revision };
};
