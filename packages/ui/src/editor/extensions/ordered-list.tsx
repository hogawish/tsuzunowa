import { wrappingInputRule } from '@tiptap/core';
import { OrderedList } from '@tiptap/extension-list';

import { defaultClasses } from '@colanode/ui/editor/classes';

export const OrderedListNode = OrderedList.extend({
  addInputRules() {
    return [
      ...(this.parent?.() ?? []),
      // Lettered and roman lists, which so far only came from imports.
      wrappingInputRule({
        find: /^([ai])\.\s$/,
        type: this.type,
        getAttributes: (match) => ({ type: match[1] }),
        joinPredicate: (match, previous) => previous.attrs.type === match[1],
      }),
    ];
  },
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
