import { Columns2, Columns3 } from 'lucide-react';

import { EditorCommand } from '@colanode/client/types';
import { EditorNodeTypes } from '@colanode/core';

function columnsCommand(count: 2 | 3): EditorCommand {
  return {
    key: `columns-${count}`,
    name: `${count} columns`,
    description: `Insert ${count} equal-width columns`,
    keywords: ['columns', 'layout', '段組み', `${count}列`],
    icon: count === 2 ? Columns2 : Columns3,
    disabled: false,
    handler: ({ editor, range }) => {
      const { doc, schema } = editor.state;
      const $from = doc.resolve(range.from);
      if ($from.depth === 0 || !$from.parent.isTextblock) return;

      const columnList = schema.nodes[EditorNodeTypes.ColumnList]!;
      const parent = $from.node(-1);
      const replace =
        $from.parent.type.name === EditorNodeTypes.Paragraph &&
        range.from === $from.start() &&
        range.to === $from.end();
      const index = $from.index(-1) + (replace ? 0 : 1);
      if (!parent.canReplaceWith(index, index + (replace ? 1 : 0), columnList))
        return;

      const from = replace ? $from.before() : $from.after();
      const to = $from.after();
      const layout = {
        type: EditorNodeTypes.ColumnList,
        content: Array.from({ length: count }, () => ({
          type: EditorNodeTypes.Column,
          content: [{ type: EditorNodeTypes.Paragraph }],
        })),
      };

      editor
        .chain()
        .focus()
        .command(({ tr, commands }) => {
          if (!replace) tr.delete(range.from, range.to);
          const needsTrailingParagraph =
            $from.index(-1) === parent.childCount - 1;
          return commands.insertContentAt(
            { from: tr.mapping.map(from), to: tr.mapping.map(to) },
            needsTrailingParagraph
              ? [layout, { type: EditorNodeTypes.Paragraph }]
              : layout,
            { updateSelection: false }
          );
        })
        .setTextSelection(from - (replace ? 0 : range.to - range.from) + 3)
        .run();
    },
  };
}

export const TwoColumnsCommand = columnsCommand(2);
export const ThreeColumnsCommand = columnsCommand(3);
