/* eslint-disable @typescript-eslint/no-explicit-any */
import { isEqual } from 'lodash-es';
import * as Y from 'yjs';

import { EditorNodeTypes } from '@colanode/core';

import {
  type Leaf,
  normalizeLeaves,
  readLeaves,
  writeLeaves,
} from './block-text';
import { place, writeAlike } from './containers';

type Block = { content?: Leaf[] | null; [key: string]: any };
type Body = { type: string; blocks?: Record<string, Block> | null };

export const REMOVED = 'removed';

export const isRemoved = (block: unknown) =>
  block instanceof Y.Map && block.get(REMOVED) === true;

const structuralBlockKeys = new Set([
  'id',
  'parentId',
  'index',
  'type',
  REMOVED,
]);

const canCheckpointText = (text: Y.Text): boolean => {
  if (Object.keys(text.getAttributes()).length) return false;

  const runs = text.toDelta();
  for (let item = text._start; item; item = item.right) {
    if (item.deleted || !(item.content instanceof Y.ContentFormat)) continue;
    const { key, value } = item.content;
    if (
      value !== null &&
      !runs.some(({ attributes }: { attributes?: Record<string, unknown> }) =>
        isEqual(attributes?.[key], value)
      )
    )
      return false;
  }
  return true;
};

/** Retained block maps can outlive their content in the rendered body. */
export const canCheckpointBody = (root: Y.Map<unknown>): boolean => {
  const blocks = root.get('blocks');
  if (blocks === undefined) return true;
  if (!(blocks instanceof Y.Map)) return false;
  for (const block of blocks.values()) {
    if (!(block instanceof Y.Map)) return false;
    for (const [key, value] of block.entries()) {
      if (value instanceof Y.Text && !canCheckpointText(value)) {
        return false;
      }
      if (!isRemoved(block)) continue;
      if (key === 'content' && value instanceof Y.Text && value.length === 0) {
        continue;
      }
      if (!structuralBlockKeys.has(key)) return false;
    }
  }
  return true;
};

/** What a text is made from must never lead to anything else: see `writeAlike`. */
const toText = (doc: Y.Doc, block: Y.Map<any>) => {
  const stored = block.get('content');
  const leaves = normalizeLeaves(
    stored instanceof Y.Array ? stored.toJSON() : []
  );
  writeAlike(
    doc,
    [
      'block-text',
      place(block._item),
      place(block._map.get('content')),
      leaves,
    ],
    () => {
      const text = new Y.Text();
      block.set('content', text);
      writeLeaves(text, leaves);
    }
  );
};

/**
 * Older versions store what is in a block as a list, of which one person's edit
 * replaced another's. A block becomes one text when it is about to change.
 */
export const prepareBlockText = (
  doc: Y.Doc,
  blocks: Y.Map<any>,
  next: Record<string, Block>
) => {
  blocks.forEach((block, id) => {
    if (!(block instanceof Y.Map)) return;
    const stored = block.get('content');
    if (stored instanceof Y.Text) return;
    const before = stored instanceof Y.Array ? stored.toJSON() : [];
    const after = next[id]?.content ?? [];
    if (before.length === 0 && after.length === 0) return;
    // An empty run of text shows as nothing, and leaves with the next save.
    const hasEmptyText = before.some((leaf) => leaf.text === '');
    if (
      hasEmptyText
        ? !isEqual(before, after)
        : !isEqual(normalizeLeaves(before), normalizeLeaves(after))
    )
      toText(doc, block);
  });
};

/**
 * Takes a block away with the text it has now. What someone else is writing in
 * it at this moment is not part of that text, and shows the block again.
 */
export const removeBlock = (blocks: Y.Map<any>, id: string) => {
  const block = blocks.get(id);
  if (!(block instanceof Y.Map)) {
    blocks.delete(id);
    return;
  }
  if (isRemoved(block)) return;
  const text = block.get('content');
  if (text instanceof Y.Text) text.delete(0, text.length);
  block.set(REMOVED, true);
};

const toJSON = (value: unknown) =>
  value instanceof Y.AbstractType ? value.toJSON() : value;

/** These have a place only inside of the block they are made for. */
const INNER_TYPES = new Set<string>([
  EditorNodeTypes.Column,
  EditorNodeTypes.ListItem,
  EditorNodeTypes.TaskItem,
  EditorNodeTypes.TableRow,
  EditorNodeTypes.TableHeader,
  EditorNodeTypes.TableCell,
]);

/**
 * Two people can each move a block into the block that the other one moves.
 * Then both hold each other and neither is on the page. Of such a ring one block
 * is read as standing on the page itself, with the rest inside of it. It is
 * chosen by its id, so everyone reads the same.
 */
const openRings = (blocks: Record<string, Block>, bodyId: string) => {
  const done = new Set<string>();
  for (const start of Object.keys(blocks)) {
    const path: string[] = [];
    let id = start;
    while (blocks[id] && !done.has(id)) {
      done.add(id);
      path.push(id);
      id = blocks[id]!.parentId;
    }
    const from = path.indexOf(id);
    if (from === -1) continue;
    const first = path
      .slice(from)
      .filter((id) => !INNER_TYPES.has(blocks[id]!.type))
      .sort()[0];
    if (first) blocks[first]!.parentId = bodyId;
  }
};

/** `bodyId` is the page or row whose body it is. */
export const readBody = (root: Y.Map<any>, bodyId?: string): Body => {
  const body: Record<string, unknown> = {};
  root.forEach((value, key) => {
    if (key !== 'blocks') body[key] = toJSON(value);
  });
  const stored = root.get('blocks');
  if (!(stored instanceof Y.Map)) return body as Body;

  const blocks: Record<string, Block> = {};
  const removed = new Map<string, Block>();
  stored.forEach((map, id) => {
    if (!(map instanceof Y.Map)) return;
    const block: Block = {};
    map.forEach((value, key) => {
      if (key === REMOVED) return;
      if (value instanceof Y.Text) {
        const leaves = readLeaves(value);
        if (leaves.length > 0) block[key] = leaves;
      } else {
        block[key] = toJSON(value);
      }
    });
    if (isRemoved(map) && !block.content?.length) removed.set(id, block);
    else blocks[id] = block;
  });
  // What holds a block that is there has to be there too.
  for (const block of removed.size > 0 ? Object.values(blocks) : []) {
    let parentId = block.parentId as string;
    while (removed.has(parentId)) {
      const parent = removed.get(parentId)!;
      blocks[parentId] = parent;
      removed.delete(parentId);
      parentId = parent.parentId;
    }
  }
  if (bodyId) openRings(blocks, bodyId);
  // Blocks that two people put in the same place have the same index. Devices
  // hear of them in a different order, and would show them in that order.
  const ids = Object.keys(blocks).sort();
  return {
    ...body,
    blocks: Object.fromEntries(ids.map((id) => [id, blocks[id]])),
  } as Body;
};

const holdsOthers = (item: Y.Item, own: number): boolean => {
  const type = (item.content as { type?: unknown }).type;
  if (type instanceof Y.Map)
    return [...type._map.values()].some((child) => holdsOthers(child, own));
  if (!(type instanceof Y.Text)) return false;
  for (let child = type._start; child; child = child.right)
    if (!child.deleted && child.countable && child.id.client !== own)
      return true;
  return false;
};

/** Undo takes back what was written here, not what others wrote inside of it. */
export const writtenByOthers = (item: Y.Item, own: number): boolean => {
  if (holdsOthers(item, own)) return true;
  // Nor what the block they wrote in was made with, like its place.
  const holder = (item.parent as Y.AbstractType<any> | null)?._item;
  return (
    item.parentSub !== null &&
    item.left === null &&
    holder?.id.client === own &&
    holdsOthers(holder, own)
  );
};
