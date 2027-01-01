// Which blocks differ between two versions of a body, and how those of one
// difference are put back into the body as it is now.
import { isEqual } from 'lodash-es';

import {
  compareString,
  EditorNodeTypes,
  generateFractionalIndex,
  generateId,
  IdType,
  type Block,
  type DocumentContent,
  type HistoryBodyChange,
} from '@colanode/core';

type Blocks = Record<string, Block>;

export const blockText = (block: Block) =>
  block.content?.map((leaf) => leaf.text ?? '').join('') ?? '';

const summarize = (block: Block) => ({
  type: block.type,
  text: blockText(block),
});

const sameContent = (a: Block, b: Block) =>
  a.type === b.type &&
  isEqual(a.content ?? null, b.content ?? null) &&
  isEqual(a.attrs ?? null, b.attrs ?? null);

const samePlace = (a: Block, b: Block) =>
  a.parentId === b.parentId && a.index === b.index;

export const compareDocumentBodies = (
  before: DocumentContent,
  after: DocumentContent
): HistoryBodyChange[] => {
  const previous = new Map(Object.entries(before.blocks ?? {}));
  const current = new Map(Object.entries(after.blocks ?? {}));
  const ordered = [...current].sort(([, a], [, b]) =>
    compareString(a.index, b.index)
  );
  const ids = new Set([...ordered.map(([id]) => id), ...previous.keys()]);
  const changes: HistoryBodyChange[] = [];

  for (const id of ids) {
    const oldBlock = previous.get(id);
    const newBlock = current.get(id);
    const kind = !oldBlock
      ? 'added'
      : !newBlock
        ? 'removed'
        : !sameContent(oldBlock, newBlock)
          ? 'changed'
          : !samePlace(oldBlock, newBlock)
            ? 'moved'
            : null;

    if (kind) {
      changes.push({
        id,
        kind,
        before: oldBlock ? summarize(oldBlock) : null,
        after: newBlock ? summarize(newBlock) : null,
      });
    }
  }

  return changes;
};

const types = EditorNodeTypes;
/** Blocks that hold text and marks, never other blocks. */
const textTypes = new Set<string>([
  types.Paragraph,
  types.Heading1,
  types.Heading2,
  types.Heading3,
  types.CodeBlock,
  types.HorizontalRule,
]);
/** Blocks that only exist inside of another. */
const partTypes = new Set<string>([
  types.ListItem,
  types.TaskItem,
  types.TableRow,
  types.TableCell,
  types.TableHeader,
  types.Column,
]);
/** Blocks any one part of can go while the others stay. */
const looseTypes = new Set<string>([
  types.BulletList,
  types.OrderedList,
  types.TaskList,
  types.Table,
  types.Blockquote,
]);
/** Blocks that are nothing without their parts. */
const frameTypes = new Set<string>([
  types.BulletList,
  types.OrderedList,
  types.TaskList,
  types.Table,
  types.TableRow,
  types.ColumnList,
]);
/** Blocks that need a paragraph to write in. */
const holderTypes = new Set<string>([
  types.ListItem,
  types.TaskItem,
  types.TableCell,
  types.TableHeader,
  types.Column,
  types.Blockquote,
  types.Toggle,
]);

/**
 * Undoes what changed between `before` and `after` in `current`, and nothing
 * else. Of the blocks others have written since, none is lost: something they
 * put inside of a block that would go keeps it there.
 */
export const restoreBlocks = (
  documentId: string,
  current: Blocks,
  before: Blocks,
  after: Blocks
): Blocks => {
  const blocks = { ...current };
  const holdsLater = (id: string): boolean =>
    Object.values(current).some(
      (child) =>
        child.parentId === id &&
        (after[child.id]?.parentId !== id || holdsLater(child.id))
    );

  const added = new Set<string>();
  const placed = new Set<string>();
  const holding = new Set<string>();
  for (const id of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const old = before[id];
    const then = after[id];
    if (!old) {
      if (blocks[id]) added.add(id);
      continue;
    }
    const changed = !then || !sameContent(old, then);
    const moved = !then || !samePlace(old, then);
    if (!changed && !moved) continue;
    const now = blocks[id];
    if (!now) {
      if (!changed) continue;
      blocks[id] = old;
      placed.add(id);
      continue;
    }
    // Text cannot hold what somebody has put inside since.
    const takesText = changed && !(textTypes.has(old.type) && holdsLater(id));
    if (changed && !takesText) holding.add(id);
    const place = moved ? old : now;
    blocks[id] = {
      ...(takesText ? old : now),
      parentId: place.parentId,
      index: place.index,
    };
    if (moved) placed.add(id);
  }

  putInPlace(documentId, blocks, current, before, placed);
  const emptied = removeAdded(blocks, added, holding);
  for (const id of placed) emptied.add(id);
  for (const id of Object.keys(before))
    if (blocks[id] && blocks[id] !== current[id]) emptied.add(id);
  for (const id of placed) {
    const left = current[id]?.parentId;
    if (left) emptied.add(left);
  }
  fillEmptied(blocks, emptied);
  return blocks;
};

/** Finds a parent and a position for each block that was put back. */
const putInPlace = (
  documentId: string,
  blocks: Blocks,
  current: Blocks,
  before: Blocks,
  placed: Set<string>
) => {
  // A set goes on to what is added to it on the way.
  for (const id of placed) {
    const block = blocks[id]!;
    const seen = new Set([id]);
    let parentId = block.parentId;
    while (parentId !== documentId && blocks[parentId] && !seen.has(parentId)) {
      seen.add(parentId);
      parentId = blocks[parentId]!.parentId;
    }
    if (parentId === documentId) continue;
    const now = current[id];
    if (seen.has(parentId) && now) {
      // Its old parent is inside of it now.
      blocks[id] = { ...block, parentId: now.parentId, index: now.index };
      continue;
    }
    const parent = before[block.parentId];
    if (!blocks[block.parentId] && partTypes.has(block.type) && parent) {
      blocks[parent.id] = parent;
      placed.add(parent.id);
      continue;
    }
    if (blocks[block.parentId]) continue;
    const last = Object.values(blocks)
      .filter((other) => other.parentId === documentId)
      .map((other) => other.index)
      .sort(compareString)
      .at(-1);
    blocks[id] = {
      ...block,
      parentId: documentId,
      index: generateFractionalIndex(last, null),
    };
  }

  const inOrder = [...placed].sort((a, b) =>
    compareString(blocks[a]!.index, blocks[b]!.index)
  );
  for (const id of inOrder) {
    const block = blocks[id]!;
    const others = Object.values(blocks)
      .filter((other) => other.parentId === block.parentId && other.id !== id)
      .map((other) => other.index)
      .sort(compareString);
    // Something written since can have been given the same place.
    if (!others.includes(block.index)) continue;
    const next = others.find((index) => index > block.index) ?? null;
    blocks[id] = {
      ...block,
      index: generateFractionalIndex(block.index, next),
    };
  }
};

/**
 * Takes away what was added. Returns the blocks something was taken from.
 * `kept` are blocks that stay what they became, for what others put inside.
 */
const removeAdded = (blocks: Blocks, added: Set<string>, kept: Set<string>) => {
  const children = new Map<string, string[]>();
  for (const block of Object.values(blocks)) {
    const siblings = children.get(block.parentId) ?? [];
    siblings.push(block.id);
    children.set(block.parentId, siblings);
  }
  const holding = new Map<string, boolean>();
  const holdsOthers = (id: string): boolean => {
    const known = holding.get(id);
    if (known !== undefined) return known;
    holding.set(id, false);
    const holds = (children.get(id) ?? []).some(
      (child) => !added.has(child) || holdsOthers(child)
    );
    holding.set(id, holds);
    return holds;
  };
  // Whether a block that was added stays, with what is above it known first.
  const staying = new Map<string, boolean>();
  const stays = (id: string): boolean => {
    const known = staying.get(id);
    if (known !== undefined) return known;
    staying.set(id, true);
    const parent = blocks[id] && blocks[blocks[id].parentId];
    const result =
      holdsOthers(id) ||
      (!!parent &&
        !looseTypes.has(parent.type) &&
        (kept.has(parent.id) || (added.has(parent.id) && stays(parent.id))));
    staying.set(id, result);
    return result;
  };

  const emptied = new Set<string>();
  for (const id of [...added].filter((id) => !stays(id))) {
    emptied.add(blocks[id]!.parentId);
    delete blocks[id];
  }
  return emptied;
};

/** The editor cannot show a list without items, or an item without text. */
const fillEmptied = (blocks: Blocks, emptied: Set<string>) => {
  for (const id of emptied) {
    const block = blocks[id];
    if (!block) continue;
    if (Object.values(blocks).some((other) => other.parentId === id)) continue;
    if (frameTypes.has(block.type)) {
      delete blocks[id];
      // Looked at again, also when it has been before.
      emptied.delete(block.parentId);
      emptied.add(block.parentId);
    } else if (holderTypes.has(block.type)) {
      const paragraph: Block = {
        id: generateId(IdType.Block),
        type: types.Paragraph,
        parentId: id,
        index: generateFractionalIndex(null, null),
      };
      blocks[paragraph.id] = paragraph;
    }
  }
};
