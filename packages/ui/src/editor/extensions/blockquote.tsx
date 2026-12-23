import { mergeAttributes } from '@tiptap/core';
import { Blockquote } from '@tiptap/extension-blockquote';

import { defaultClasses } from '@colanode/ui/editor/classes';
import { containerIcon, containerAttributes } from '@colanode/ui/lib/container';

// Older editors understand the entire subtree as a quote, including child IDs.
export const BlockquoteNode = Blockquote.extend({
  addAttributes() {
    return {
      container: {
        default: null,
        rendered: false,
        parseHTML: (element) =>
          element.dataset.type === 'container' ? true : null,
      },
      icon: {
        default: null,
        rendered: false,
        parseHTML: (element) =>
          element.dataset.type === 'container'
            ? containerIcon(element.dataset.icon)
            : null,
      },
    };
  },
  renderHTML({ node, HTMLAttributes }) {
    if (node.attrs.container === true) {
      const attrs = { ...HTMLAttributes };
      delete attrs['data-block-background'];
      return [
        'blockquote',
        mergeAttributes(
          attrs,
          containerAttributes(node.attrs.icon, node.attrs.blockBackground)
        ),
        0,
      ];
    }
    return [
      'blockquote',
      mergeAttributes({ class: defaultClasses.blockquote }, HTMLAttributes),
      0,
    ];
  },
});
