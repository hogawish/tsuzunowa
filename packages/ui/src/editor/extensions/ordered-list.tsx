import { OrderedList } from '@tiptap/extension-list';

import { defaultClasses } from '@colanode/ui/editor/classes';

export const OrderedListNode = OrderedList.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      preserveStart: { default: false, rendered: false, keepOnSplit: false },
    };
  },
}).configure({
  HTMLAttributes: {
    class: defaultClasses.orderedList,
  },
});
