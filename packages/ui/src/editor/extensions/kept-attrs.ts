import { Extension } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import { ReplaceAroundStep } from '@tiptap/pm/transform';

import { KEPT_ATTRS } from '@colanode/client/lib';
import {
  isKept,
  readKeptAttrs,
  writeKeptAttrs,
} from '@colanode/ui/lib/kept-attrs';

/**
 * Has every block and mark carry the attributes that this version does not
 * know, wherever it goes: see `keepUnknownAttrs`.
 */
export const KeptAttrsExtension = Extension.create({
  name: 'keptAttrs',
  addGlobalAttributes() {
    return [
      {
        types: '*',
        attributes: {
          [KEPT_ATTRS]: {
            default: null,
            parseHTML: readKeptAttrs,
            renderHTML: (attrs) => writeKeptAttrs(attrs[KEPT_ATTRS]),
          },
        },
      },
    ];
  },
  addProseMirrorPlugins() {
    return [
      new Plugin({
        // Typing "# ", say, makes a new kind of block without the attributes
        // of the old one. What nobody can see here, nobody chose to remove.
        appendTransaction(transactions, _, state) {
          const { tr } = state;
          transactions.forEach((transaction, index) => {
            transaction.steps.forEach((step, stepIndex) => {
              if (
                !(step instanceof ReplaceAroundStep) ||
                step.gapFrom !== step.from + 1 ||
                step.gapTo !== step.to - 1 ||
                step.insert !== 1 ||
                step.slice.size !== 2
              )
                return;
              const before = transaction.docs[stepIndex]?.nodeAt(step.from);
              const kept = before?.attrs[KEPT_ATTRS];
              // Put around a block, the new one is not in its place.
              if (!isKept(kept) || !before?.isTextblock) return;
              let pos = transaction.mapping
                .slice(stepIndex + 1)
                .map(step.from, 1);
              for (const later of transactions.slice(index + 1))
                pos = later.mapping.map(pos, 1);
              const after = tr.doc.nodeAt(pos);
              if (after?.isTextblock && !isKept(after.attrs[KEPT_ATTRS]))
                tr.setNodeAttribute(pos, KEPT_ATTRS, kept);
            });
          });
          return tr.docChanged ? tr : null;
        },
      }),
    ];
  },
});
