import type { Selectable, Transaction } from 'kysely';
import { isEqual } from 'lodash-es';

import type {
  KeptValueTable,
  WorkspaceDatabaseSchema,
} from '@colanode/client/databases/workspace';
import {
  type KeptValue,
  type PlaceValue,
  TITLE_PLACE,
} from '@colanode/client/types/kept-values';
import type { LocalNode } from '@colanode/client/types/nodes';
import type { FieldValue } from '@colanode/core';

export const writePlaceValue = (value: PlaceValue) =>
  value === null ? null : JSON.stringify(value);
const readPlaceValue = (value: string | null) =>
  value === null ? null : (JSON.parse(value) as PlaceValue);

export const mapKeptValue = (row: Selectable<KeptValueTable>): KeptValue => ({
  nodeId: row.node_id,
  place: row.place,
  base: readPlaceValue(row.base),
  mine: readPlaceValue(row.mine),
  createdAt: row.created_at,
});

/** Takes out what is kept for a node that goes away. */
export const takeKeptValues = async (
  trx: Transaction<WorkspaceDatabaseSchema>,
  nodeId: string
): Promise<KeptValue[]> => {
  const rows = await trx
    .deleteFrom('kept_values')
    .where('node_id', '=', nodeId)
    .returningAll()
    .execute();
  return rows.map(mapKeptValue);
};

/** What is in a place now. Undefined when the node has no such place. */
export const readPlace = (
  node: LocalNode,
  place: string
): PlaceValue | undefined => {
  if (place === TITLE_PLACE)
    return node.type === 'record' || node.type === 'page'
      ? node.name || null
      : undefined;
  return node.type === 'record' ? (node.fields[place] ?? null) : undefined;
};

/** Whether there is nothing left to choose between. */
export const isSettled = (node: LocalNode, kept: KeptValue) =>
  isEqual(readPlace(node, kept.place), kept.mine || null);

/** The node as it would be with the kept values, for a copy of them. */
export const withKeptValues = (
  node: LocalNode,
  kept: KeptValue[]
): LocalNode => {
  let next = node;
  for (const { place, mine } of kept) {
    if (place === TITLE_PLACE) {
      if (next.type === 'record' || next.type === 'page')
        next = { ...next, name: (mine as string | null) ?? '' };
    } else if (next.type === 'record') {
      const fields = { ...next.fields };
      if (mine) fields[place] = mine as FieldValue;
      else delete fields[place];
      next = { ...next, fields };
    }
  }
  return next;
};
