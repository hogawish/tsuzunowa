import { ChevronRight, Heading1, Heading2, Heading3 } from 'lucide-react';

import { EditorCommand } from '@colanode/client/types';
import { type ToggleHeadingLevel } from '@colanode/core';

export const ToggleCommand: EditorCommand = {
  key: 'toggle',
  name: 'Toggle',
  description: 'Insert a collapsible toggle block',
  keywords: ['toggle', 'collapse', 'collapsible', 'fold', 'details'],
  icon: ChevronRight,
  disabled: false,
  handler: ({ editor, range }) => {
    editor.chain().focus().deleteRange(range).setToggle().run();
  },
};

export const ToggleHeadingCommands: EditorCommand[] = ([1, 2, 3] as const).map(
  (level: ToggleHeadingLevel) => ({
    key: `toggle-heading-${level}`,
    name: `Toggle heading ${level}`,
    description: 'Insert a collapsible heading',
    keywords: ['toggle', 'heading', `h${level}`, 'collapse'],
    icon: { 1: Heading1, 2: Heading2, 3: Heading3 }[level],
    disabled: false,
    handler: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setToggle(level).run();
    },
  })
);
