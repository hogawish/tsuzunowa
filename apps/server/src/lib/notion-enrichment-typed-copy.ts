import { isDeepStrictEqual } from 'node:util';

import { sql, type RawBuilder } from 'kysely';

import {
  generateFractionalIndex,
  getNodeModel,
  type FieldAttributes,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { eventBus } from '@colanode/server/lib/event-bus';
import {
  persistRepairAttributes,
  readRepairNode,
  readRepairUser,
  repairConflict,
  repairUnavailable,
} from '@colanode/server/lib/notion-repair-context';
import type { AccountContext } from '@colanode/server/types/api';

const supported = new Set([
  'boolean',
  'date',
  'email',
  'multi_select',
  'number',
  'phone',
  'select',
  'url',
  'collaborator',
]);

// This is equivalent to parent_id=id OR attributes.databaseId=id, but the
// explicit mismatch guard permits the tiny partial index for the second leg.
export const enrichmentRecordScope = (databaseId: string) => sql<boolean>`(
  parent_id = ${databaseId} OR (
    parent_id IS DISTINCT FROM attributes ->> 'databaseId'
    AND attributes ->> 'databaseId' = ${databaseId}
  )
)`;

// The import writes a text value into every column of every row, so a column
// the export left blank still carries a key: buildNotionRecordFields in the ui
// package stores an empty string for it. That empty string is the blank, and
// counts as no value. Whitespace counts as a value, because the import does
// not trim text either. Both places that ask whether a column is in use read
// this one definition.
export const enrichmentValueSet = (value: RawBuilder<unknown>) =>
  sql<boolean>`${value} IS NOT NULL
    AND ${value} <> '{"type": "text", "value": ""}'::jsonb`;

// Rename the original label and add a new field atomically. Never reinterpret
// or copy the original text values:
// an offline client may still deliver a text write after this transaction.
export async function addNotionTypedCopy(
  workspaceId: string,
  account: AccountContext,
  databaseId: string,
  sourceName: string,
  sourceField: FieldAttributes,
  field: FieldAttributes
) {
  const event = await database.transaction().execute(async (trx) => {
    const user = await readRepairUser(trx, workspaceId, account, true);
    if (!user) throw repairUnavailable();
    const ctx = { trx, user, lock: true };
    const { row, node, nodes } = await readRepairNode(ctx, databaseId);
    if (
      node.type !== 'database' ||
      node.locked ||
      node.publicationId ||
      !getNodeModel('database').canUpdateAttributes({
        user,
        tree: nodes,
        node,
        attributes: node,
      })
    )
      throw repairUnavailable();
    if (
      sourceField.type !== 'text' ||
      field.id === sourceField.id ||
      !supported.has(field.type) ||
      field.name !== sourceName ||
      ![sourceName, sourceName + '(文字列変換)'].includes(sourceField.name) ||
      !isDeepStrictEqual(node.fields[sourceField.id], sourceField) ||
      Object.values(node.fields).some(
        (other) =>
          (other.id !== field.id &&
            other.id !== sourceField.id &&
            other.name === field.name) ||
          (other.id !== sourceField.id &&
            other.name === sourceName + '(文字列変換)')
      )
    )
      throw repairConflict('The original or companion column changed.');
    const existing = node.fields[field.id];
    if (existing) {
      if (
        !isDeepStrictEqual(existing, field) ||
        sourceField.name !== sourceName + '(文字列変換)'
      )
        throw repairConflict('The companion column changed.');
      return null;
    }
    const last =
      Object.values(node.fields)
        .map(({ index }) => index)
        .sort()
        .at(-1) ?? null;
    if (field.index !== generateFractionalIndex(last, null))
      throw repairConflict('The destination columns changed.');
    // Eligibility is checked in the same transaction; it is not a promise
    // that an offline write cannot arrive later. Such writes keep their text
    // field and are never copied into the companion. Return at most one row.
    // The original counts as used only when it holds a value: the import left a
    // blank in every column it found empty. The companion is a new column, so
    // anything at all under it is an orphan value and still refuses.
    const used = await trx
      .selectFrom('nodes')
      .select('id')
      .where('workspace_id', '=', workspaceId)
      .where('type', '=', 'record')
      .where(enrichmentRecordScope(databaseId))
      .where(
        sql<boolean>`((${field.type !== 'collaborator'} AND ${enrichmentValueSet(
          sql`attributes -> 'fields' -> ${sourceField.id}`
        )}) OR (attributes -> 'fields') ? ${field.id})`
      )
      .limit(1)
      .executeTakeFirst();
    if (used)
      throw repairConflict(
        'The original or companion column is already in use.'
      );
    return persistRepairAttributes(ctx, row, {
      ...node,
      fields: {
        ...node.fields,
        [sourceField.id]: { ...sourceField, name: sourceName + '(文字列変換)' },
        [field.id]: field,
      },
    });
  });
  if (event) eventBus.publish(event);
}
