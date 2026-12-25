import type { Collection } from '@tanstack/react-db';
import { cloneDeep, omitBy, pick } from 'lodash-es';
import { createElement } from 'react';
import { toast } from 'sonner';

import { mapNodeAttributes } from '@colanode/client/lib';
import type { LocalNode, StoredUndoneChange } from '@colanode/client/types';
import {
  type Change,
  compare,
  describeNode,
  reapply,
} from '@colanode/ui/lib/node-changes';
import {
  addRefusedChanges,
  copyText,
  forgetRefused,
  refusedText,
  type RefusedChange,
  tryRefusedAgain,
} from '@colanode/ui/lib/refused-changes';

type Nodes = Pick<
  Collection<LocalNode, string>,
  'id' | 'get' | 'has' | 'insert' | 'update'
>;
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
let notice:
  | {
      id: string;
      undone: Map<string, Undone>;
      refused: Map<string, RefusedChange>;
    }
  | undefined;
let notices = 0;

/** Without what the collection adds to a node it hands out, like `$synced`. */
const stored = (node: LocalNode) =>
  omitBy(node, (_, key) => key.startsWith('$')) as LocalNode;

const describe = (
  undone: Pick<Undone, 'name' | 'isNew'>[],
  isUnknown: boolean
) => {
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

const tryUndoneAgain = (undone: Undone[]) => {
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
    const {
      next,
      open,
      left: changed,
    } = reapply(stored(current), changes.values());
    left += changed;
    if (open.length === 0) continue;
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
  return left;
};

const tryAgain = async (undone: Undone[], refused: RefusedChange[]) => {
  let left = tryUndoneAgain(undone);
  const lost: RefusedChange[] = [];
  const failed: RefusedChange[] = [];
  // One after the other: a page has to be there before what is in it.
  for (const change of refused) {
    const result = await tryRefusedAgain(change);
    if (result === 'failed') failed.push(change);
    if (result === 'changed') {
      left++;
      lost.push(change);
    }
  }
  if (left > 0) {
    const text = refusedText(lost);
    toast.error(
      'Some changes were not made again, because the content has changed.',
      text
        ? {
            duration: Infinity,
            closeButton: true,
            action: { label: 'Copy text', onClick: () => copyText(text) },
          }
        : undefined
    );
  }
  if (failed.length > 0) {
    const { refused } = (notice ??= openNotice());
    for (const change of failed) refused.set(change.node.id, change);
    showNotice(false);
  }
};

const openNotice = () => ({
  // A closing notice takes a second one with its id along, so each has its own.
  id: `unsaved-changes-${++notices}`,
  undone: new Map<string, Undone>(),
  refused: new Map<string, RefusedChange>(),
});

const showNotice = (isUnknown: boolean) => {
  if (!notice) return;
  const { id } = notice;
  const undone = [...notice.undone.values()];
  const refused = [...notice.refused.values()];
  const close = () => {
    if (notice?.id === id) notice = undefined;
  };
  const [first] = refused;
  const isOnlyGone = undone.length === 0 && refused.every((c) => c.isGone);
  const text = refusedText(refused);
  toast.error(
    isOnlyGone && first && refused.length === 1
      ? `Your changes to ${first.name} could not be saved. It was deleted, or you no longer have access to it.`
      : describe([...undone, ...refused], isUnknown),
    {
      id,
      // It holds what someone wrote, so it stays until they have decided.
      duration: Infinity,
      closeButton: true,
      onDismiss: () => {
        close();
        for (const change of refused) forgetRefused(change);
      },
      // Set either way: the notice keeps what an earlier call gave it.
      cancel: text
        ? // A plain button of the library would close the notice, and the text
          // may not have reached the clipboard.
          createElement(
            'button',
            {
              'data-button': true,
              'data-cancel': true,
              onClick: () => copyText(text),
            },
            'Copy text'
          )
        : undefined,
      action: isOnlyGone
        ? undefined
        : {
            label: 'Try again',
            onClick: () => {
              close();
              void tryAgain(undone, refused);
            },
          },
    }
  );
};

/**
 * Says that the server refused changes that were saved on this device, and
 * that they were taken back. They are kept on the device until the person has
 * tried again or closed the notice.
 */
export const reportRefused = (userId: string, stored: StoredUndoneChange[]) => {
  const refused = new Map(notice?.refused);
  if (!addRefusedChanges(refused, userId, stored)) return;
  notice ??= openNotice();
  notice.refused = refused;
  showNotice(false);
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
  const { undone } = (notice ??= openNotice());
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
  showNotice(isUnknown);
};
