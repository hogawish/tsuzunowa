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
    editor
      .chain()
      .focus()
      .deleteRange(range)
      .toggleNode('paragraph', 'paragraph')
      .toggleBlockquote()
      .run();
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
