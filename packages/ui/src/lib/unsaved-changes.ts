import type { Collection } from '@tanstack/react-db';
import {
  cloneDeep,
  get,
  isEqual,
  isPlainObject,
  omitBy,
  pick,
  setWith,
  unset,
} from 'lodash-es';
import { toast } from 'sonner';

import { mapNodeAttributes } from '@colanode/client/lib';
import type { LocalNode } from '@colanode/client/types';

type Nodes = Pick<
  Collection<LocalNode, string>,
  'id' | 'get' | 'has' | 'insert' | 'update'
>;
type Change = { path: string[]; from: unknown; to: unknown };
type Undone = {
  nodes: Nodes;
  /** What is on screen, with everything that is about to be taken back. */
  node: LocalNode;
  /** What it is called, which is not the name that was just undone. */
  name: string;
  isNew: boolean;
  changes: Map<string, Change>;
};

/** One notice, however many writes fail while it is open. */
let notice: { id: string; undone: Map<string, Undone> } | undefined;
let notices = 0;

const nodeNames: Partial<Record<LocalNode['type'], string>> = {
  database_view: 'view',
};

export const describeNode = (node: LocalNode) => {
  const type = nodeNames[node.type] ?? node.type;
  const name = 'name' in node ? node.name : undefined;
  return name ? `the ${type} “${name}”` : `the ${type}`;
};

/** Without what the collection adds to a node it hands out, like `$synced`. */
const stored = (node: LocalNode) =>
  omitBy(node, (_, key) => key.startsWith('$')) as LocalNode;

const compare = (from: unknown, to: unknown, path: string[] = []): Change[] => {
  if (isEqual(from, to)) return [];
  if (!isPlainObject(from) || !isPlainObject(to)) return [{ path, from, to }];
  const before = from as Record<string, unknown>;
  const after = to as Record<string, unknown>;
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap(
    (key) => compare(before[key], after[key], [...path, key])
  );
};

const describe = (undone: Undone[], isUnknown: boolean) => {
  const [only, ...others] = undone;
  if (!only || others.length > 0)
    return isUnknown
      ? 'Could not confirm that some changes were saved.'
      : 'Some changes could not be saved and were undone.';
  if (only.isNew)
    return isUnknown
      ? `Could not confirm that ${only.name} was created.`
      : `Could not create ${only.name}.`;
  return isUnknown
    ? `Could not confirm that the change to ${only.name} was saved.`
    : `The change to ${only.name} could not be saved and was undone.`;
};

const tryAgain = (undone: Undone[]) => {
  let left = 0;
  for (const { nodes, node, isNew, changes } of undone) {
    if (isNew) {
      // It is there when the first attempt was saved after all.
      if (!nodes.has(node.id)) nodes.insert(node);
      continue;
    }
    const current = nodes.get(node.id);
    if (!current) {
      left += changes.size;
      continue;
    }
    // Someone may have changed the same thing since. Theirs is kept.
    const wanted = [...changes.values()].filter(
      ({ path, to }) => !isEqual(get(current, path), to)
    );
    const open = wanted.filter(({ path, from }) =>
      isEqual(get(current, path), from)
    );
    left += wanted.length - open.length;
    if (open.length === 0) continue;
    const next = cloneDeep(stored(current));
    for (const { path, to } of open) {
      if (to === undefined) unset(next, path);
      else setWith(next, path, cloneDeep(to), Object);
    }
    nodes.update(node.id, (draft) => {
      Object.assign(
        draft,
        pick(
          next,
          open.map(({ path }) => path[0]!)
        )
      );
    });
  }
  if (left > 0)
    toast.error(
      'Some changes were not made again, because the content has changed.'
    );
};

/**
 * Says that new nodes or a change were not saved, and offers to make them
 * again, so that nothing has to be typed twice. Call it before the write is
 * taken back: what is on screen then still has the edits next to the failed
 * one, which are taken back with it.
 */
export const reportUndone = (
  nodes: Nodes,
  writes: { before?: LocalNode; after: LocalNode }[],
  isUnknown: boolean
) => {
  // A closing notice takes a second one with its id along, so each has its own.
  notice ??= { id: `unsaved-changes-${++notices}`, undone: new Map() };
  const { id, undone } = notice;
  for (const { before, after } of writes) {
    const node = cloneDeep(stored(nodes.get(after.id) ?? after));
    const key = `${nodes.id}:${node.id}`;
    const earlier = undone.get(key);
    const changes = earlier?.changes ?? new Map<string, Change>();
    if (before)
      for (const change of compare(
        mapNodeAttributes(stored(before)),
        mapNodeAttributes(node)
      ))
        changes.set(JSON.stringify(change.path), cloneDeep(change));
    undone.set(key, {
      nodes,
      node,
      name: earlier?.name ?? describeNode(before ?? node),
      isNew: !before || !!earlier?.isNew,
      changes,
    });
  }
  const close = () => {
    if (notice?.id === id) notice = undefined;
  };
  const all = [...undone.values()];
  toast.error(describe(all, isUnknown), {
    id,
    // It holds what someone wrote, so it stays until they have decided.
    duration: Infinity,
    closeButton: true,
    onDismiss: close,
    action: {
      label: 'Try again',
      onClick: () => {
        close();
        tryAgain(all);
      },
    },
  });
};
