import { mergeAttributes, wrappingInputRule } from '@tiptap/core';
import { Blockquote } from '@tiptap/extension-blockquote';
import type { Node as PMNode } from '@tiptap/pm/model';
import type { Selection } from '@tiptap/pm/state';

import { defaultClasses } from '@colanode/ui/editor/classes';
import { containerIcon, containerAttributes } from '@colanode/ui/lib/container';

const isContainer = (node: PMNode | null | undefined) =>
  node?.type.name === 'blockquote' && node.attrs.container === true;

const inQuote = ({ $from, $to }: Selection) => {
  const parent = $from.blockRange($to)?.parent;
  return parent?.type.name === 'blockquote' && !isContainer(parent);
};

// Older editors understand the entire subtree as a quote, including child IDs.
export const BlockquoteNode = Blockquote.extend({
  // Only ordinary quotes participate in quote lifting and automatic joins.
  addCommands() {
    return {
      ...this.parent?.(),
      toggleBlockquote:
        () =>
        ({ commands, tr }) =>
          inQuote(tr.selection)
            ? commands.lift(this.name)
            : commands.wrapIn(this.name),
      unsetBlockquote:
        () =>
        ({ commands, tr }) =>
          inQuote(tr.selection) && commands.lift(this.name),
    };
  },
  addInputRules() {
    return [
      wrappingInputRule({
        // ">" starts a toggle.
        find: /^\s*"\s$/,
        type: this.type,
        joinPredicate: (_, previous) => !isContainer(previous),
      }),
    ];
  },
  addKeyboardShortcuts() {
    const base = this.parent?.();
    const backspace = () => {
      const { empty, $from } = this.editor.state.selection;
      if (!empty || $from.parentOffset !== 0 || !$from.parent.isTextblock)
        return false;
      const parent = $from.node(-1);
      const index = $from.index(-1);
      const previous = index ? parent.child(index - 1) : null;
      // Tiptap normally lifts a quote child or pulls the next paragraph
      // into the quote. Join adjacent text lines only inside this group.
      if (isContainer(previous)) return true;
      if (isContainer(parent)) {
        if (previous?.isTextblock) this.editor.commands.joinBackward();
        return true;
      }
      return false;
    };
    const deleteForward = () => {
      const { empty, $from } = this.editor.state.selection;
      if (
        !empty ||
        !$from.parent.isTextblock ||
        $from.parentOffset !== $from.parent.content.size
      )
        return false;
      const parent = $from.node(-1);
      const next = parent.maybeChild($from.index(-1) + 1);
      return isContainer(next) || (!next && isContainer(parent));
    };
    return {
      ...base,
      Delete: deleteForward,
      'Mod-Delete': deleteForward,
      Backspace: (props) => backspace() || !!base?.Backspace?.(props),
      'Mod-Backspace': backspace,
      'Shift-Backspace': backspace,
      Enter: () => {
        const { empty, $from } = this.editor.state.selection;
        if (
          !empty ||
          !$from.parent.isTextblock ||
          $from.parent.type.spec.code ||
          $from.parent.content.size ||
          !isContainer($from.node(-1))
        )
          return false;
        const parent = $from.node(-1);
        if (parent.childCount > 1 && $from.index(-1) === parent.childCount - 1)
          return false;
        return this.editor.commands.splitBlock();
      },
    };
  },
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
            ? containerIcon(element.dataset.iconImage ?? element.dataset.icon)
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
