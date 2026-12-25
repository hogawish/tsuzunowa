import {
  cloneDeep,
  get,
  isEqual,
  isPlainObject,
  setWith,
  unset,
} from 'lodash-es';

import type { LocalNode } from '@colanode/client/types';

export type Change = { path: string[]; from: unknown; to: unknown };

const nodeNames: Partial<Record<LocalNode['type'], string>> = {
  database_view: 'view',
};

export const describeNode = (node: LocalNode) => {
  const type = nodeNames[node.type] ?? node.type;
  const name = 'name' in node ? node.name : undefined;
  return name ? `the ${type} “${name}”` : `the ${type}`;
};

/** What differs, down to the values that are not objects themselves. */
export const compare = (
  from: unknown,
  to: unknown,
  path: string[] = []
): Change[] => {
  if (isEqual(from, to)) return [];
  if (!isPlainObject(from) || !isPlainObject(to)) return [{ path, from, to }];
  const before = from as Record<string, unknown>;
  const after = to as Record<string, unknown>;
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap(
    (key) => compare(before[key], after[key], [...path, key])
  );
};

/** Makes the changes again, except where the content has changed since. */
export const reapply = <T extends object>(
  current: T,
  changes: Iterable<Change>
) => {
  // Someone may have changed the same thing since. Theirs is kept.
  const wanted = [...changes].filter(
    ({ path, to }) => !isEqual(get(current, path), to)
  );
  const open = wanted.filter(({ path, from }) =>
    isEqual(get(current, path), from)
  );
  const next = cloneDeep(current);
  for (const { path, to } of open) {
    if (to === undefined) unset(next, path);
    else setWith(next, path, cloneDeep(to), Object);
  }
  return { next, open, left: wanted.length - open.length };
};
