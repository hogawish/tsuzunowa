import { Extension } from '@tiptap/core';
import { isHistoryTransaction } from '@tiptap/pm/history';
import { Plugin, PluginKey, type Transaction } from '@tiptap/pm/state';
import { canJoin } from '@tiptap/pm/transform';

import { nodeIndent } from '@colanode/ui/lib/block-indent';

const changedRanges = (transactions: readonly Transaction[]) => {
  const ranges: [number, number][] = [];
  transactions.forEach((transaction, transactionIndex) => {
    transaction.mapping.maps.forEach((map, mapIndex) => {
      map.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
        let from = transaction.mapping.slice(mapIndex + 1).map(newStart, -1);
        let to = transaction.mapping.slice(mapIndex + 1).map(newEnd, 1);
        for (const later of transactions.slice(transactionIndex + 1)) {
          from = later.mapping.map(from, -1);
          to = later.mapping.map(to, 1);
        }
        ranges.push([Math.max(0, from - 1), to + 1]);
      });
    });
  });
  return ranges;
};

/** Join adjacent lists only when doing so preserves their nesting level. */
export const AutoJoiner = Extension.create({
  name: 'autoJoiner',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey('autoJoiner'),
        appendTransaction(transactions, _old, state) {
          if (!transactions.some((tr) => tr.docChanged)) return null;
          const roots = transactions.map(
            (tr): Transaction => tr.getMeta('appendedTransaction') ?? tr
          );
          if (
            roots.some(
              (tr) =>
                tr.getMeta('preventUpdate') !== undefined ||
                isHistoryTransaction(tr)
            )
          )
            return null;
          const ranges = changedRanges(transactions);
          if (!ranges.length) return null;
          const positions: number[] = [];
          const scan = (parent: typeof state.doc, start: number) => {
            if (parent.childCount < 2) return true;
            let pos = start + (parent.type.name === 'doc' ? 0 : 1);
            for (let index = 1; index < parent.childCount; index++) {
              const before = parent.child(index - 1);
              const after = parent.child(index);
              pos += before.nodeSize;
              if (
                before.type === after.type &&
                (before.type.name === 'bulletList' ||
                  (before.type.name === 'orderedList' &&
                    before.attrs.type === after.attrs.type &&
                    // A later number the writer kept is not the next item.
                    (after.attrs.start ===
                      before.attrs.start + before.childCount ||
                      (after.attrs.start === 1 &&
                        !after.attrs.preserveStart)))) &&
                nodeIndent(before) === nodeIndent(after) &&
                ranges.some(([from, to]) => pos >= from && pos <= to) &&
                canJoin(state.doc, pos)
              )
                positions.push(pos);
            }
            return true;
          };
          scan(state.doc, 0);
          state.doc.descendants(scan);
          if (!positions.length) return null;
          const tr = state.tr;
          for (const pos of positions.sort((a, b) => b - a)) tr.join(pos);
          return tr;
        },
      }),
    ];
  },
});
