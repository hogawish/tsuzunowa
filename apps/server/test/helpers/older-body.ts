import { isDeepStrictEqual } from 'node:util';

import * as Y from 'yjs';

import type { Block, DocumentContent } from '@colanode/core';

const toMap = (values: object) => new Y.Map(Object.entries(values));
const toStored = (key: string, value: unknown) =>
  key === 'content' ? Y.Array.from((value as object[]).map(toMap)) : value;

/**
 * A body as devices wrote it while the text of a block was a list, of which one
 * person's edit replaced another's. Such edits stay in the history.
 */
export class OlderBody {
  private readonly doc = new Y.Doc();

  constructor(updates: Uint8Array[]) {
    for (const update of updates) Y.applyUpdate(this.doc, update);
  }

  public change(write: (blocks: Record<string, Block>) => void): Uint8Array {
    const known = Y.encodeStateVector(this.doc);
    this.doc.transact(() => {
      const root = this.doc.getMap('object');
      if (!root.has('blocks')) {
        root.set('type', 'rich_text');
        root.set('blocks', new Y.Map());
      }
      const stored = root.get('blocks') as Y.Map<Y.Map<unknown>>;
      const before = (root.toJSON() as DocumentContent).blocks;
      const after = structuredClone(before);
      write(after);
      for (const id of Object.keys(before)) if (!after[id]) stored.delete(id);
      for (const [id, block] of Object.entries(after)) {
        if (!stored.has(id)) stored.set(id, new Y.Map());
        for (const [key, value] of Object.entries(block))
          if (!isDeepStrictEqual(value, before[id]?.[key as keyof Block]))
            stored.get(id)!.set(key, toStored(key, value));
      }
    });
    return Y.encodeStateAsUpdate(this.doc, known);
  }
}
