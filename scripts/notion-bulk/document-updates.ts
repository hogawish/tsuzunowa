import {
  BODY_FORM,
  generateId,
  IdType,
  richTextContentSchema,
  type Block,
  type BlockLeaf,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';

import type { BodyMutation } from './checkpoint';

export const MUTATION_LIMIT = 8 * 1024 ** 2;

export function bodyMutation(
  documentId: string,
  update: Uint8Array,
  createdAt = new Date().toISOString()
): BodyMutation {
  return {
    type: 'document.update',
    id: generateId(IdType.Mutation),
    createdAt,
    data: {
      documentId,
      updateId: generateId(IdType.Update),
      createdAt,
      data: encodeState(update),
      form: BODY_FORM,
    },
  };
}

export function planDocument(
  documentId: string,
  blocks: Record<string, Block>,
  limit = MUTATION_LIMIT
): { updates: BodyMutation[]; bytes: number; blocked: boolean } {
  const createdAt = new Date().toISOString();

  function encode(doc: YDoc, content: Record<string, Block>) {
    const update = doc.update(richTextContentSchema, {
      type: 'rich_text',
      blocks: content,
    });
    if (!update) return null;
    const mutation = bodyMutation(documentId, update, createdAt);
    const size = Buffer.byteLength(JSON.stringify({ mutations: [mutation] }));
    return { mutation, size };
  }

  const entire = encode(new YDoc(), blocks);
  const bytes = entire?.size ?? 0;
  if (!entire || entire.size <= limit) {
    return { updates: entire ? [entire.mutation] : [], bytes, blocked: false };
  }

  // Every accepted delta builds on the previous CRDT state. Oversized trials
  // run on a copy so their Yjs clocks never leave gaps in the saved sequence.
  let state: Uint8Array | undefined;
  let written: Record<string, Block> = {};
  const updates: BodyMutation[] = [];

  function commit(next: Record<string, Block>) {
    const doc = new YDoc(state);
    const result = encode(doc, next);
    if (result && result.size > limit) return false;
    if (result) {
      updates.push(result.mutation);
      state = doc.getState();
    }
    written = next;
    return true;
  }

  function appendBlockBody(block: Block) {
    const content = block.content;
    if (
      !content?.length ||
      !commit({ ...written, [block.id]: { ...block, content: [] } })
    )
      return false;

    function commitContent(leaves: BlockLeaf[]) {
      return commit({ ...written, [block.id]: { ...block, content: leaves } });
    }

    function appendText(leaf: BlockLeaf) {
      const value = leaf.text;
      if (!value) return false;
      const text = value;

      function append(start: number, end: number): boolean {
        const prefix = written[block.id]?.content ?? [];
        if (
          commitContent([...prefix, { ...leaf, text: text.slice(start, end) }])
        )
          return true;

        // Keep one block and preserve its marks, even when a single text run
        // is large. Adjacent segments render together inside that block.
        let middle = start + Math.floor((end - start) / 2);
        const code = text.charCodeAt(middle);
        if (code >= 0xdc00 && code <= 0xdfff) middle++;
        return (
          middle > start &&
          middle < end &&
          append(start, middle) &&
          append(middle, end)
        );
      }

      return append(0, text.length);
    }

    function appendLeaves(leaves: BlockLeaf[]): boolean {
      const prefix = written[block.id]?.content ?? [];
      if (commitContent([...prefix, ...leaves])) return true;
      if (leaves.length === 1) return appendText(leaves[0]!);
      const split = Math.floor(leaves.length / 2);
      return (
        appendLeaves(leaves.slice(0, split)) &&
        appendLeaves(leaves.slice(split))
      );
    }

    return appendLeaves(content);
  }

  function appendBlocks(entries: [string, Block][]): boolean {
    if (commit({ ...written, ...Object.fromEntries(entries) })) return true;
    if (entries.length === 1) return appendBlockBody(entries[0]![1]);
    const split = Math.floor(entries.length / 2);
    return (
      appendBlocks(entries.slice(0, split)) &&
      appendBlocks(entries.slice(split))
    );
  }

  const entries = Object.entries(blocks);
  const split = Math.floor(entries.length / 2);
  const saved =
    entries.length === 1
      ? appendBlockBody(entries[0]![1])
      : appendBlocks(entries.slice(0, split)) &&
        appendBlocks(entries.slice(split));
  return { updates: saved ? updates : [], bytes, blocked: !saved };
}
