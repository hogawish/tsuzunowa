// Added in the Tsuzunowa fork.
import { Extension, InputRule } from '@tiptap/core';
import type { NodeType } from '@tiptap/pm/model';

import { TEXT_ALIGN_BLOCKS } from '@colanode/ui/lib/block-align';
import { readTextAlign } from '@colanode/ui/lib/image-layout';

/**
 * Text moved to the center or the right. Only an alignment chosen here is
 * read back, not one that text from elsewhere happens to carry.
 */
export const TextAlignExtension = Extension.create({
  name: 'blockTextAlign',
  addGlobalAttributes() {
    return [
      {
        types: TEXT_ALIGN_BLOCKS,
        attributes: {
          textAlign: {
            default: null,
            parseHTML: (element) =>
              readTextAlign(element.getAttribute('data-text-align')),
            renderHTML: (attrs) => {
              const alignment = readTextAlign(attrs.textAlign);
              return alignment ? { 'data-text-align': alignment } : {};
            },
          },
        },
      },
    ];
  },
});

/** Makes a heading of the line, which stays where it is aligned. */
export const headingInputRule = (find: RegExp, type: NodeType) =>
  new InputRule({
    find,
    handler: ({ state, range }) => {
      const $start = state.doc.resolve(range.from);
      if (
        !$start
          .node(-1)
          .canReplaceWith($start.index(-1), $start.indexAfter(-1), type)
      )
        return null;
      const { textAlign } = $start.parent.attrs;
      state.tr
        .delete(range.from, range.to)
        .setBlockType(
          range.from,
          range.from,
          type,
          textAlign ? { textAlign } : null
        );
    },
  });
