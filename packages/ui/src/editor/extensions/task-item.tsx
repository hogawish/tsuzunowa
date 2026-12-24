import { TaskItem } from '@tiptap/extension-list';

import { defaultClasses } from '@colanode/ui/editor/classes';

export const TaskItemNode = TaskItem.configure({
  // As in Notion, a to-do holds what is nested under it.
  nested: true,
  HTMLAttributes: {
    class: defaultClasses.taskItem,
  },
});
