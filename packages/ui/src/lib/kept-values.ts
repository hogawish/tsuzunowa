import { isEqual } from 'lodash-es';

import { type KeptValue, TITLE_PLACE } from '@colanode/client/types';
import {
  clearCell,
  type FieldAttributes,
  type FieldValue,
  fieldValueText,
  previousFields,
  readFieldCell,
} from '@colanode/core';

type Node = {
  id: string;
  name?: string | null;
  fields?: Record<string, FieldValue>;
};

export type KeptChoice = {
  kept: KeptValue;
  /** As text, or null for an empty one. */
  mine: string | null;
  current: string | null;
  /** The type of the column has changed, so it can only be read. */
  isOlderType: boolean;
};

const asText = (field: FieldAttributes, value: FieldValue | null) => {
  if (field.type === 'date' && value?.type === 'string') {
    const date = new Date(value.value);
    // As the cell shows it.
    if (Number.isFinite(date.getTime())) return date.toLocaleDateString();
  }
  // An option that is gone has no name any more.
  return value && (fieldValueText(field, value) ?? '—');
};

/** What there is to choose from in the title. */
export const findKeptTitle = (
  keptValues: KeptValue[],
  node: Node
): KeptChoice | null => {
  const kept = keptValues.find(({ place }) => place === TITLE_PLACE);
  if (!kept) return null;
  const mine = (kept.mine as string | null) || null;
  const current = node.name || null;
  return mine === current ? null : { kept, mine, current, isOlderType: false };
};

/** What there is to choose from in a cell. */
export const findKeptCell = (
  keptValues: KeptValue[],
  node: Node,
  field: FieldAttributes
): KeptChoice | null => {
  if (keptValues.length === 0) return null;
  for (const version of [field, ...previousFields(field).reverse()]) {
    const kept = keptValues.find(({ place }) => place === version.id);
    if (!kept) continue;
    const value = node.fields?.[field.id] ?? null;
    const isOlderType = version.id !== field.id;
    if (!isOlderType && isEqual(kept.mine, value)) continue;
    return {
      kept,
      mine: asText(version, kept.mine as FieldValue | null),
      current:
        asText(field, value) ??
        readFieldCell(node.fields ?? {}, field).original,
      isOlderType,
    };
  }
  return null;
};

/** Enters a kept value, as if the person had just typed it. */
export const setCell = (
  fields: Record<string, FieldValue>,
  field: FieldAttributes,
  value: FieldValue | null
): Record<string, FieldValue> => {
  const next = { ...fields };
  if (value) next[field.id] = value;
  else clearCell(next, field.id, field);
  return next;
};
