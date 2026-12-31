import { isEqual, isPlainObject } from 'lodash-es';

import type { FieldValue } from '@colanode/core';
import { mergeText } from '@colanode/crdt';

type Values = Record<string, unknown>;

const isObject = (value: unknown): value is Values => isPlainObject(value);

type Mergeable = Extract<FieldValue, { type: 'text' | 'string_array' }>;

const isMergeable = (value: unknown): value is Mergeable =>
  isObject(value) &&
  ((value.type === 'text' && typeof value.value === 'string') ||
    (value.type === 'string_array' && Array.isArray(value.value)));

/** Leaves out what was taken out, and adds what was added. */
const mergeList = (current: string[], before: string[], after: string[]) => [
  ...new Set([
    ...current.filter((id) => after.includes(id) || !before.includes(id)),
    ...after.filter((id) => !before.includes(id)),
  ]),
];

/**
 * The text or list of a cell that two people changed, with what both did, or
 * for a text that they changed in one place, with what was done here. Null
 * when it is not one, or when somebody made it a value of another type. A cell
 * with nothing left in it has no value, also when neither of them emptied it
 * alone. One that somebody stored as empty stays in the form they gave it.
 */
const mergeCell = (current: unknown, before: unknown, after: unknown) => {
  const cells = [current, before, after].filter(
    (value) => value !== undefined && value !== null
  );
  const type = isMergeable(cells[0]) ? cells[0].type : null;
  if (!cells.every((cell) => isMergeable(cell) && cell.type === type))
    return null;
  if (isEqual(current ?? undefined, before ?? undefined))
    return { value: after ?? undefined };
  const [now, from, to] = [current, before, after].map(
    (cell) => (cell as Mergeable | null | undefined)?.value
  );
  const value =
    type === 'text'
      ? mergeText(
          (now as string) ?? '',
          (from as string) ?? '',
          (to as string) ?? ''
        )
      : mergeList(
          (now as string[]) ?? [],
          (from as string[]) ?? [],
          (to as string[]) ?? []
        );
  if (value.length) return { value: { type, value } };
  const empty = to?.length ? (now?.length ? undefined : current) : after;
  return { value: empty ?? undefined };
};

const merge = (current: unknown, before: unknown, after: unknown): unknown => {
  // Null and a missing value are stored alike.
  if (isEqual(before ?? undefined, after ?? undefined)) return current;
  const cell = mergeCell(current, before, after);
  if (cell) return cell.value;
  if (!isObject(current) || !isObject(after)) return after;
  // What a value of another type holds does not fit into this one.
  if (current.type !== after.type) return after;

  const from = isObject(before) ? before : {};
  const next: Values = { ...current };
  for (const key of new Set([...Object.keys(from), ...Object.keys(after)])) {
    const value = merge(current[key], from[key], after[key]);
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  return next;
};

/**
 * Makes one person's edit on what is stored now. `before` is what they started
 * from and `after` what they left. Only what differs between the two is theirs
 * to write: the rest may have been changed by someone else in the meantime. A
 * value that both changed becomes the one written here. In a record, the name
 * and the cells that hold a text or a list keep what both did, as far as they
 * did not change one place of a text. Any other list is one value.
 */
export const mergeEdit = <T extends object>(
  current: T,
  before: T,
  after: T
): T => {
  const next = merge(current, before, after) as T;
  const [now, from, to] = [current, before, after] as Values[];
  if (
    now?.type === 'record' &&
    typeof now.name === 'string' &&
    typeof from?.name === 'string' &&
    typeof to?.name === 'string'
  )
    return { ...next, name: mergeText(now.name, from.name, to.name) };
  return next;
};

/** Whether everything that an edit changes is still as it was before it. */
export const isStillBefore = (
  current: unknown,
  before: unknown,
  after: unknown
): boolean => {
  if (isEqual(before ?? undefined, after ?? undefined)) return true;
  if (!isObject(before) || !isObject(after))
    return isEqual(current ?? undefined, before ?? undefined);
  return (
    isObject(current) &&
    [...new Set([...Object.keys(before), ...Object.keys(after)])].every((key) =>
      isStillBefore(current[key], before[key], after[key])
    )
  );
};

/** One cell given a value by somebody who saw `before`. Null is an empty one. */
export const mergeFieldValue = (
  current: FieldValue | undefined,
  before: FieldValue | null,
  after: FieldValue | null
): FieldValue | null => {
  const cell = mergeCell(current, before, after);
  return cell ? ((cell.value ?? null) as FieldValue | null) : after;
};
