/* eslint-disable @typescript-eslint/no-explicit-any */
import { isEqual } from 'lodash-es';
import * as Y from 'yjs';

import { type Leaf, normalizeLeaves, readLeaves, writeLeaves } from './block-text';

type Block = { content?: Leaf[] | null; [key: string]: any };
type Body = { type: string; blocks?: Record<string, Block> | null };

const REMOVED = 'removed';
// Part of what the ids below are made of. What is written under an id must
// never change: raise this when it has to.
const FORM = 1;

/** 53 bits, so that it is never the id Yjs gives a device, which has 32. */
const hash = (text: string) => {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    a = Math.imul(a ^ code, 2654435761);
    b = Math.imul(b ^ code, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return 2 ** 32 * (1 + (b & 0xfffff)) + (a >>> 0);
};

/**
 * Writes what every device that starts from the same place writes alike. Done
 * by two of them at once, it is the same change, and is made once.
 */
const writeAlike = (doc: Y.Doc, from: unknown, write: () => void) => {
  const own = doc.clientID;
  doc.clientID = hash(JSON.stringify([FORM, from]));
  try {
    doc.transact(write);
  } finally {
    doc.clientID = own;
  }
};

const place = (item: Y.Item | null | undefined) =>
  item ? [item.id.client, item.id.clock] : null;

export const isRemoved = (block: unknown) =>
  block instanceof Y.Map && block.get(REMOVED) === true;

const toText = (doc: Y.Doc, block: Y.Map<any>) => {
  const stored = block.get('content');
  const leaves: Leaf[] = stored instanceof Y.Array ? stored.toJSON() : [];
  writeAlike(
    doc,
    [place(block._item), place(block._map.get('content')), leaves],
    () => {
      const text = new Y.Text();
      block.set('content', text);
      writeLeaves(text, leaves);
    }
  );
};

/** Makes the body, and one text of what is about to change in it. */
export const prepareBlockText = (doc: Y.Doc, root: Y.Map<any>, body: Body) => {
  if (!(root.get('blocks') instanceof Y.Map))
    writeAlike(doc, ['body', place(root._map.get('blocks'))], () => {
      root.set('type', 'rich_text');
      root.set('blocks', new Y.Map());
    });
  const blocks = root.get('blocks') as Y.Map<any>;
  blocks.forEach((block, id) => {
    if (!(block instanceof Y.Map)) return;
    const stored = block.get('content');
    if (stored instanceof Y.Text) return;
    const next = body.blocks?.[id]?.content ?? [];
    const now = stored instanceof Y.Array ? stored.toJSON() : [];
    if (now.length === 0 && next.length === 0) return;
    if (!isEqual(normalizeLeaves(now), normalizeLeaves(next))) toText(doc, block);
  });
};

/**
 * Takes a block away with the text it has now. What someone else is writing in
 * it at this moment is not part of that text, and shows the block again.
 */
export const removeBlock = (block: Y.Map<any>) => {
  const text = block.get('content');
  if (text instanceof Y.Text) text.delete(0, text.length);
  block.set(REMOVED, true);
};

export const readBody = (root: Y.Map<any>): Body => {
  const blocks: Record<string, Block> = {};
  const removed = new Map<string, Block>();
  const { blocks: _, ...rest } = Object.fromEntries(
    [...root.entries()].map(([key, value]) => [
      key,
      value instanceof Y.AbstractType && key !== 'blocks' ? value.toJSON() : value,
    ])
  );
  const stored = root.get('blocks');
  if (!(stored instanceof Y.Map)) return rest as Body;
  stored.forEach((map, id) => {
    if (!(map instanceof Y.Map)) return;
    const block: Block = {};
    map.forEach((value, key) => {
      if (key === REMOVED) return;
      if (value instanceof Y.Text) {
        const leaves = readLeaves(value);
        if (leaves.length > 0) block[key] = leaves;
      } else {
        block[key] = value instanceof Y.AbstractType ? value.toJSON() : value;
      }
    });
    if (isRemoved(map) && !block.content?.length) removed.set(id, block);
    else blocks[id] = block;
  });
  // What holds a block that is there has to be there too.
  if (removed.size > 0)
    for (const block of Object.values(blocks)) {
      let parentId = block.parentId as string;
      while (removed.has(parentId)) {
        blocks[parentId] = removed.get(parentId)!;
        removed.delete(parentId);
        parentId = blocks[parentId]!.parentId;
      }
    }
  return { ...rest, blocks } as Body;
};

const holdsOthers = (item: Y.Item, own: number): boolean => {
  const type = (item.content as { type?: unknown }).type;
  if (type instanceof Y.Map)
    return [...type._map.values()].some((child) => holdsOthers(child, own));
  if (!(type instanceof Y.Text)) return false;
  for (let child = type._start; child; child = child.right)
    if (!child.deleted && child.countable && child.id.client !== own) return true;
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
