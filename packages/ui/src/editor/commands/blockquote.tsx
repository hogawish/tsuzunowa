import { CommandManager } from '@tiptap/core';
import { Quote, SquareDashed } from 'lucide-react';

import { EditorCommand } from '@colanode/client/types';
import { wrapContainerSelection } from '@colanode/ui/lib/container-actions';

export const BlockquoteCommand: EditorCommand = {
  key: 'blockquote',
  name: 'Blockquote',
  description: 'Insert a blockquote',
  keywords: ['blockquote', 'quote'],
  icon: Quote,
  disabled: false,
  handler: ({ editor, range }) => {
    if (editor.isDestroyed || !editor.isEditable) return;
    const { tr, selection } = editor.state;
    const { $from } = selection;
    if (
      !selection.empty ||
      $from.pos !== range.to ||
      range.from < $from.start() ||
      range.from >= range.to ||
      tr.doc.textBetween(range.from, range.to)[0] !== '/'
    )
      return;
    const parent = $from.node(-1);
    const first = $from.index(-1) === 0;
    // A toggle always needs its summary. Never consume a command we cannot apply.
    if (first && parent.type.name === 'toggle') return;
    // A supplied transaction keeps the chain local until every step succeeds.
    // Lift only the selected list item, before the slash deletion moves its range.
    const chain = new CommandManager({ editor }).createChain(tr);
    const list = first && ['listItem', 'taskItem'].includes(parent.type.name);
    if (list) chain.liftListItem(parent.type);
    chain.deleteRange({
      from: tr.mapping.map(range.from),
      to: tr.mapping.map(range.to),
    });
    if ($from.parent.type.name !== 'paragraph') chain.setNode('paragraph');
    if (list) chain.wrapIn('blockquote');
    else chain.toggleBlockquote();
    if (!chain.run()) return;
    editor.view.dispatch(tr.scrollIntoView());
    editor.view.focus();
  },
};

export const ContainerCommand: EditorCommand = {
  key: 'container',
  name: 'Container',
  description: 'Group blocks with an optional icon and background',
  keywords: ['container', 'callout', 'box', '囲み'],
  icon: SquareDashed,
  disabled: false,
  handler: ({ editor, range }) => {
    wrapContainerSelection(editor, range);
  },
};
