/* eslint-disable @typescript-eslint/no-explicit-any */
import * as Y from 'yjs';

import {
  BLOCK_TEXT_FORM,
  blockTypeForms,
  BODY_FORM,
  EMPTY_TEXT_FORM,
} from '@colanode/core';

import { isRemoved, REMOVED } from './blocks';

/**
 * - `applied`: the edit is in the document.
 * - `wait`: it can be sent again by a newer app, which writes it in the new form.
 * - `refused`: it was made on a page that did not show all that was in it.
 */
export type EditResult = 'applied' | 'wait' | 'refused';

/**
 * Whether a change writes block text, which earlier versions cannot read. Lists
 * and maps, which they use, never hold any of this.
 */
export const holdsBlockText = (update: Uint8Array): boolean =>
  Y.decodeUpdate(update).structs.some(
    (struct) =>
      struct instanceof Y.Item &&
      (struct.content instanceof Y.ContentString ||
        struct.content instanceof Y.ContentFormat ||
        struct.content instanceof Y.ContentEmbed ||
        (struct.content instanceof Y.ContentType &&
          struct.content.type instanceof Y.Text) ||
        struct.parentSub === REMOVED)
  );

/** What an app needs to know to show a block, and what becomes of its edits. */
const readNeeds = (block: Y.Map<any>): { shown: number; text: number } => {
  const content = block.get('content');
  const hasEmptyText =
    content instanceof Y.Array &&
    content
      .toArray()
      .some(
        (leaf) =>
          leaf instanceof Y.Map &&
          leaf.get('type') === 'text' &&
          !leaf.get('text')
      );
  return {
    shown: Math.max(
      blockTypeForms[block.get('type')] ?? 0,
      hasEmptyText ? EMPTY_TEXT_FORM : 0
    ),
    text: content instanceof Y.Text || isRemoved(block) ? BLOCK_TEXT_FORM : 0,
  };
};

const covers = (update: ReturnType<typeof Y.decodeUpdate>, id: Y.ID) =>
  (update.ds.clients.get(id.client) ?? []).some(
    ({ clock, len }) => id.clock >= clock && id.clock < clock + len
  );

/** Whether something written in the change is in a place that is gone. */
const hidesText = (
  doc: Y.Doc,
  update: Uint8Array,
  known: Map<number, number>
) => {
  const decoded = Y.decodeUpdate(update);
  return decoded.structs.some((struct) => {
    if (!(struct instanceof Y.Item)) return false;
    const { client, clock } = struct.id;
    if (clock < (known.get(client) ?? 0) || covers(decoded, struct.id))
      return false;
    if (Y.getState(doc.store, client) <= clock) return false;
    const stored = Y.getItem(doc.store, struct.id) as Y.Item | Y.GC;
    return stored instanceof Y.GC || stored.deleted;
  });
};

export const applyOlderEdit = (
  doc: Y.Doc,
  update: Uint8Array,
  form: number
): EditResult => {
  const root = doc.getMap<any>('object');
  const blocks = root.get('blocks');
  const cannotShow = new Set<string>();
  const cannotWrite = new Set<string>();
  if (form < BODY_FORM && blocks instanceof Y.Map)
    blocks.forEach((block, id) => {
      if (!(block instanceof Y.Map)) return;
      const { shown, text } = readNeeds(block);
      if (shown > form) cannotShow.add(id);
      if (text > form) cannotWrite.add(id);
    });
  if (cannotShow.size === 0 && cannotWrite.size === 0) {
    Y.applyUpdate(doc, update);
    return 'applied';
  }

  const known = Y.decodeStateVector(Y.encodeStateVector(doc));
  const wasComplete = !doc.store.pendingStructs && !doc.store.pendingDs;
  const changed = new Set<string>();
  let changedAll = false;
  const note = (transaction: Y.Transaction) => {
    for (const [type, keys] of transaction.changed) {
      if (type === (root as unknown)) changedAll ||= keys.has('blocks');
      else if (type === (blocks as unknown))
        for (const key of keys) changed.add(key as string);
      else {
        let holder: Y.AbstractType<any> | null = type;
        while (holder && holder.parent !== blocks) holder = holder.parent;
        if (holder?._item?.parentSub) changed.add(holder._item.parentSub);
      }
    }
  };
  doc.on('afterTransaction', note);
  try {
    Y.applyUpdate(doc, update);
  } finally {
    doc.off('afterTransaction', note);
  }

  const changes = (ids: Set<string>) =>
    ids.size > 0 && (changedAll || [...ids].some((id) => changed.has(id)));
  if (changes(cannotShow)) return 'refused';
  if (changes(cannotWrite)) return 'wait';
  // Made on text that is written anew by now, or after an edit that waits.
  if (
    hidesText(doc, update, known) ||
    (wasComplete && (doc.store.pendingStructs || doc.store.pendingDs))
  )
    return 'wait';
  return 'applied';
};
