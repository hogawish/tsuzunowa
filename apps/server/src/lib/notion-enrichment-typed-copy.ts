import { isDeepStrictEqual } from 'node:util';

import { sql } from 'kysely';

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
]);

// Add a definition only. Never reinterpret or copy the original text values:
// an offline client may still deliver a text write after this transaction.
export async function addNotionTypedCopy(
  workspaceId: string,
  account: AccountContext,
  databaseId: string,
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
      field.name !== sourceField.name + ' (Notion)' ||
      !isDeepStrictEqual(node.fields[sourceField.id], sourceField) ||
      Object.values(node.fields).filter(
        (other) => other.name === sourceField.name
      ).length !== 1 ||
      Object.values(node.fields).some(
        (other) => other.id !== field.id && other.name === field.name
      )
    )
      throw repairConflict('The original or companion column changed.');
    const existing = node.fields[field.id];
    if (existing) {
      if (!isDeepStrictEqual(existing, field))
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
    const used = await trx
      .selectFrom('nodes')
      .select('id')
      .where('workspace_id', '=', workspaceId)
      .where('type', '=', 'record')
      .where((eb) =>
        eb.or([
          eb('parent_id', '=', databaseId),
          eb(eb.ref('attributes', '->>').key('databaseId'), '=', databaseId),
        ])
      )
      .where(
        sql<boolean>`((attributes -> 'fields') ? ${sourceField.id} OR (attributes -> 'fields') ? ${field.id})`
      )
      .limit(1)
      .executeTakeFirst();
    if (used)
      throw repairConflict(
        'The original or companion column is already in use.'
      );
    return persistRepairAttributes(ctx, row, {
      ...node,
      fields: { ...node.fields, [field.id]: field },
    });
  });
  if (event) eventBus.publish(event);
}
