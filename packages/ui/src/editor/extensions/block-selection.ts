// Added in the Tsuzunowa fork.
import { type Editor, Extension } from '@tiptap/core';
import {
  AllSelection,
  NodeSelection,
  Plugin,
  PluginKey,
  Selection,
  TextSelection,
} from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';

import { nestedBlockEnd, nodeIndent } from '@colanode/ui/lib/block-indent';
import {
  blocksTakenWith,
  BlockSelection,
  deleteBlock,
  displacesReference,
  isReference,
  PASTE_FOLLOWS,
  referenceIds,
  selectedWholeBlock,
  selectsReference,
  showNothingPasted,
  showReferencesKept,
} from '@colanode/ui/lib/block-selection';

/**
 * One tint over a selected block and everything inside and nested under it.
 * Those are indented, spaced apart and may have a background of their own, so
 * colouring each would leave gaps. It lies beside the document, which must not
 * contain anything that is not content.
 */
class SelectionArea {
  private readonly box = document.createElement('div');
  private readonly resize?: ResizeObserver;

  constructor(private readonly view: EditorView) {
    this.box.dataset.blockSelection = '';
    this.box.setAttribute('aria-hidden', 'true');
    if (typeof ResizeObserver !== 'undefined') {
      this.resize = new ResizeObserver(() => this.update());
      this.resize.observe(view.dom);
    }
    this.update();
  }

  update() {
    const { view, box } = this;
    const selected = selectedWholeBlock(view.state);
    const around = view.dom.parentElement;
    if (!selected || !around) {
      box.remove();
      return;
    }
    const rects: DOMRect[] = [];
    view.state.doc.nodesBetween(selected.from, selected.to, (_, pos) => {
      if (pos < selected.from) return true;
      const dom = view.nodeDOM(pos);
      if (dom instanceof HTMLElement) rects.push(dom.getBoundingClientRect());
      return false;
    });
    if (!rects.length) return;
    if (box.parentElement !== around) around.prepend(box);
    const origin = around.getBoundingClientRect();
    const left = Math.min(...rects.map((rect) => rect.left));
    const top = Math.min(...rects.map((rect) => rect.top));
    Object.assign(box.style, {
      left: `${left - origin.left}px`,
      top: `${top - origin.top}px`,
      width: `${Math.max(...rects.map((rect) => rect.right)) - left}px`,
      height: `${Math.max(...rects.map((rect) => rect.bottom)) - top}px`,
    });
  }

  destroy() {
    this.resize?.disconnect();
    this.box.remove();
  }
}

/** Put the caret at the end of the selected block's own line. */
const enterBlock = (view: EditorView) => {
  const selected = selectedWholeBlock(view.state);
  if (!selected) return false;
  const line = Selection.findFrom(selected.$from, 1, true)?.$from;
  if (!line || line.pos > selected.from + selected.node.nodeSize) return false;
  view.dispatch(
    view.state.tr
      .setSelection(TextSelection.create(view.state.doc, line.end()))
      .scrollIntoView()
  );
  return true;
};

/** Pasting goes below a selected block instead of in its place. */
const lineBelow = (view: EditorView) => {
  const selected = selectedWholeBlock(view.state);
  if (!selected) return;
  const { $to, to, node } = selected;
  const type = ['listItem', 'taskItem'].includes(node.type.name)
    ? node.type
    : view.state.schema.nodes.paragraph;
  const line = type?.createAndFill(
    type.spec.attrs?.indent ? { indent: nodeIndent(node) } : null
  );
  if (!line || !$to.parent.canReplaceWith($to.index(), $to.index(), line.type))
    return;
  const tr = view.state.tr.insert(to, line);
  view.dispatch(
    tr
      .setSelection(Selection.near(tr.doc.resolve(to + 1)))
      .setMeta(PASTE_FOLLOWS, true)
  );
};

/**
 * Select all in two steps: the text of the block the caret is in, then the
 * page. One key must not be enough to have the next letter replace a page.
 */
const selectMore = ({ state, view }: Editor) => {
  const { doc, selection, tr } = state;
  const { $from, $to, from, to } = selection;
  const block = $from.parent;
  const inOneBlock = $from.sameParent($to) && block.isTextblock;
  const wholeBlock =
    block.content.size > 0 && from === $from.start() && to === $from.end();
  if (!inOneBlock || wholeBlock) tr.setSelection(new AllSelection(doc));
  // Without text to select, the block itself shows what was selected.
  else if (!block.content.size)
    tr.setSelection(NodeSelection.create(doc, $from.before()));
  else tr.setSelection(TextSelection.create(doc, $from.start(), $from.end()));
  view.dispatch(tr);
  return true;
};

const isErasing = (event: KeyboardEvent) =>
  event.key === 'Backspace' || event.key === 'Delete';

/**
 * A selected block stands for everything inside and nested under it: that is
 * what is highlighted, copied, cut and deleted. Typing goes into the block,
 * and never replaces it.
 */
export const BlockSelectionExtension = Extension.create<{
  /** This editor cannot save the removal of an embedded item. */
  keepsReferences: boolean;
}>({
  name: 'blockSelection',
  // Ahead of the keys that act on text, and of anything that handles a paste.
  priority: 1600,

  addOptions() {
    return { keepsReferences: false };
  },

  addStorage() {
    return { keepsReferences: this.options.keepsReferences };
  },

  addKeyboardShortcuts() {
    return { 'Mod-a': ({ editor }) => selectMore(editor) };
  },

  addProseMirrorPlugins() {
    const { keepsReferences } = this.options;
    // While Backspace or Delete in text is being handled.
    let erasing = false;
    // Whether that key, and not the person, selected the block.
    const reached = new PluginKey<boolean>('blockSelection');

    return [
      new Plugin<boolean>({
        key: reached,
        state: {
          init: () => false,
          apply: (tr, value) => (tr.selectionSet ? erasing : value),
        },
        appendTransaction(_transactions, _before, state) {
          const { selection, doc, tr } = state;
          return selection instanceof NodeSelection &&
            !(selection instanceof BlockSelection) &&
            selection.node.isBlock &&
            nestedBlockEnd(doc, selection.from) > selection.to
            ? tr.setSelection(new BlockSelection(selection.$from))
            : null;
        },
        // Whatever the way, an edit that loses an embedded item is not made.
        filterTransaction(tr, state) {
          if (!keepsReferences || !tr.docChanged) return true;
          const left = referenceIds(tr.doc);
          if ([...referenceIds(state.doc)].every((id) => left.has(id)))
            return true;
          showReferencesKept();
          return false;
        },
        view: (view) => new SelectionArea(view),
        props: {
          decorations(state) {
            const selected = selectedWholeBlock(state);
            return selected
              ? DecorationSet.create(state.doc, [
                  Decoration.node(
                    selected.from,
                    selected.from + selected.node.nodeSize,
                    { class: 'selected-whole-block' }
                  ),
                ])
              : null;
          },
          handleKeyDown(view, event) {
            if (!view.editable) return false;
            const selected = selectedWholeBlock(view.state);
            if (!selected) {
              if (isErasing(event)) {
                erasing = true;
                queueMicrotask(() => (erasing = false));
              }
              return false;
            }
            // Text composed by an input method never arrives as text input.
            if (event.keyCode === 229) {
              if (!enterBlock(view)) view.dom.blur();
              return false;
            }
            if (event.key === 'Enter') return enterBlock(view);
            if (!isErasing(event)) return false;

            const references = blocksTakenWith(
              view.state.doc,
              selected.from
            ).some(({ node }) => isReference(node));
            // Erasing text stops in front of an embedded item. Holding the key
            // down, or pressing it again, must not take the item as well.
            if (event.repeat || (references && reached.getState(view.state)))
              return true;
            if (references && keepsReferences) {
              showReferencesKept();
              return true;
            }
            const tr = deleteBlock(view.state, selected.from);
            if (tr) view.dispatch(tr);
            return !!tr;
          },
          handleDOMEvents: {
            // Keys pressed while text is being composed never get to the
            // shortcuts. The browser would select the whole page by itself.
            keydown(view, event) {
              if (
                (view.composing || event.isComposing) &&
                (event.ctrlKey || event.metaKey) &&
                !event.altKey &&
                event.key.toLowerCase() === 'a'
              )
                event.preventDefault();
              return false;
            },
            // Stopped here, the clipboard keeps what it had.
            cut(view, event) {
              if (
                !keepsReferences ||
                !view.editable ||
                !selectsReference(view.state)
              )
                return false;
              event.preventDefault();
              showReferencesKept();
              return true;
            },
            dragstart(view, event) {
              const { doc, selection } = view.state;
              if (
                !keepsReferences ||
                !view.editable ||
                selection.empty ||
                !displacesReference(doc, selection.from, selection.to)
              )
                return false;
              event.preventDefault();
              showReferencesKept();
              return true;
            },
          },
          handleTextInput: (view) =>
            !!selectedWholeBlock(view.state) && !enterBlock(view),
          handlePaste(view, event, slice) {
            if (!view.editable) return false;
            // The editor would put this nothing in place of the selection.
            if (!slice.size && !event.clipboardData?.files.length) {
              showNothingPasted();
              return true;
            }
            lineBelow(view);
            return false;
          },
        },
      }),
    ];
  },
});
