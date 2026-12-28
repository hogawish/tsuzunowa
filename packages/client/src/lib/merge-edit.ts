import { isEqual, isPlainObject } from 'lodash-es';

type Values = Record<string, unknown>;

const isObject = (value: unknown): value is Values => isPlainObject(value);

const merge = (current: unknown, before: unknown, after: unknown): unknown => {
  // Null and a missing value are stored alike.
  if (isEqual(before ?? undefined, after ?? undefined)) return current;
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
 * value that both changed becomes the one written here, and a list is one
 * value.
 */
export const mergeEdit = <T extends object>(
  current: T,
  before: T,
  after: T
): T => merge(current, before, after) as T;
