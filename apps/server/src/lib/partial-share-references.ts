import { sql, type Kysely } from 'kysely';

import {
  extractNodeRole,
  hasNodeRole,
  UserStatus,
  type DatabaseAttributes,
  type FieldAttributes,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema, SelectNode } from '@colanode/server/data/schema';
import { fetchNodeTree, mapNode } from '@colanode/server/lib/nodes';
import {
  getPartialSyncScope,
  readPartialSyncScope,
} from '@colanode/server/lib/partial-sync';
import type { WorkspaceContext } from '@colanode/server/types/api';

type Scope = NonNullable<Awaited<ReturnType<typeof readPartialSyncScope>>>;
type ReferenceField = Extract<
  FieldAttributes,
  { type: 'collaborator' | 'relation' }
>;
export const isSharedReferenceField = (
  field: FieldAttributes
): field is ReferenceField =>
  field.type === 'collaborator' || field.type === 'relation';

export const readReferenceChoices = async (
  db: Kysely<DatabaseSchema>,
  workspace: WorkspaceContext,
  scope: Scope,
  row: SelectNode,
  fields: DatabaseAttributes['fields'],
  field: ReferenceField,
  options: { only?: string[]; search?: string } = {}
) => {
  const fits = (id: string) => !options.only || options.only.includes(id);
  const search = options.search ?? '';
  if (field.type === 'collaborator') {
    // The row already exposes the author names through its audit columns.
    // Do not use the workspace directory or return email addresses.
    const definitions = Object.values(fields);
    const people = [
      ...new Set([
        workspace.user.id,
        ...(definitions.some(({ type }) => type === 'created_by')
          ? [row.created_by]
          : []),
        ...(row.updated_by &&
        definitions.some(({ type }) => type === 'updated_by')
          ? [row.updated_by]
          : []),
      ]),
    ].filter(fits);
    if (!people.length) return [];
    return db
      .selectFrom('users')
      .select(['id', 'name'])
      .where('workspace_id', '=', workspace.id)
      .where('status', '=', UserStatus.Active)
      .where('role', '!=', 'none')
      .where('id', 'in', people)
      .where(
        sql<boolean>`(strpos(lower(name), lower(${search}::text)) > 0 or ${search}::text = '')`
      )
      .orderBy('name')
      .execute();
  }
  const databaseId = field.databaseId;
  if (
    !databaseId ||
    !scope.nodes.some(
      ({ id, type }) => id === databaseId && type === 'database'
    )
  )
    return [];
  const records = scope.nodes
    .filter(
      ({ id, type, parent_id }) =>
        type === 'record' && parent_id === databaseId && fits(id)
    )
    .map(({ id }) => id);
  if (!records.length) return [];
  return db
    .selectFrom('nodes')
    .select(['id', sql<string>`attributes->>'name'`.as('name')])
    .where('workspace_id', '=', workspace.id)
    .where('root_id', '=', row.root_id)
    .where('parent_id', '=', databaseId)
    .where('type', '=', 'record')
    .where(sql<string>`attributes->>'databaseId'`, '=', databaseId)
    .where('id', '=', sql<string>`any(${records}::varchar[])`)
    .where(
      sql<boolean>`(strpos(lower(attributes->>'name'), lower(${search}::text)) > 0 or ${search}::text = '')`
    )
    .orderBy('name')
    .orderBy('id')
    .$if(!options.only, (query) => query.limit(30))
    .execute();
};

export const findSharedRecordChoices = async (
  workspace: WorkspaceContext,
  input: {
    rootId: string;
    recordId: string;
    databaseId: string;
    fieldId: string;
    search: string;
  }
) => {
  const { rootId, recordId, databaseId, fieldId, search } = input;
  const scope = await getPartialSyncScope(workspace, rootId);
  if (
    !scope?.nodes.some(
      ({ id, type, parent_id }) =>
        id === recordId && type === 'record' && parent_id === databaseId
    ) ||
    !scope.nodes.some(
      ({ id, type }) => id === databaseId && type === 'database'
    )
  )
    return [];
  const path = await fetchNodeTree(recordId);
  const row = path.at(-1);
  const table = path.at(-2);
  if (
    row?.attributes.type !== 'record' ||
    table?.attributes.type !== 'database' ||
    table.id !== databaseId ||
    row.attributes.databaseId !== databaseId
  )
    return [];
  const { fields } = table.attributes;
  const field = Object.hasOwn(fields, fieldId) ? fields[fieldId] : undefined;
  if (!field || !isSharedReferenceField(field)) return [];
  const current = row.attributes.fields[fieldId];
  const selected = current?.type === 'string_array' ? current.value : [];
  const canEdit =
    !row.attributes.locked &&
    !table.attributes.locked &&
    hasNodeRole(
      extractNodeRole(path.map(mapNode), workspace.user.id, scope.roles) ??
        'viewer',
      'editor'
    );
  const read = (options: { only?: string[] }) =>
    readReferenceChoices(database, workspace, scope, row, fields, field, {
      ...options,
      search,
    });
  const choices = await read({ only: selected });
  if (canEdit) {
    // What is chosen comes first, as the rest is cut off after some.
    const chosen = new Set(choices.map(({ id }) => id));
    choices.push(...(await read({})).filter(({ id }) => !chosen.has(id)));
  }
  if (
    (await getPartialSyncScope(workspace, rootId))?.generation !==
    scope.generation
  )
    return [];
  return choices;
};
