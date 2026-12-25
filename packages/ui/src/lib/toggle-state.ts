// Added in the Tsuzunowa fork.
import type { Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode, ResolvedPos } from '@tiptap/pm/model';
import { Plugin, PluginKey, Selection, TextSelection } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

import { revealEditorToggles } from '@colanode/ui/lib/block-links';

export interface ToggleStorage {
  /** The node views subscribe here to be told to open. */
  listeners: Set<(toggleId: string) => void>;
  /** Toggles that their author is about to fill, which are to be drawn open. */
  created: Set<string>;
  /** Toggles that are drawn closed. */
  closed: Set<string>;
}

const toggleStorage = (editor: Editor) =>
  (editor.storage as unknown as { toggle?: ToggleStorage }).toggle;

/** Toggles are closed unless opened. One made here is open, to type into. */
export const markToggleCreated = (editor: Editor, id: string) =>
  toggleStorage(editor)?.created.add(id);

/** Whether this toggle was just made here. True only once. */
export const takeCreatedToggle = (editor: Editor, id: string) =>
  toggleStorage(editor)?.created.delete(id) ?? false;

interface ClosedBodies {
  closed: ReadonlySet<string>;
  decorations: DecorationSet;
}

const closedBodiesKey = new PluginKey<ClosedBodies>('toggleClosedBodies');

const refresh = (editor: Editor) => {
  if (editor.isDestroyed || !closedBodiesKey.getState(editor.state)) return;
  editor.view.dispatch(
    editor.state.tr
      .setMeta(closedBodiesKey, true)
      .setMeta('addToHistory', false)
  );
};

/** Tell the document which toggles are drawn closed. */
export const setToggleClosed = (
  editor: Editor,
  id: string,
  closed: boolean
) => {
  const storage = toggleStorage(editor);
  if (!storage || storage.closed.has(id) === closed) return;
  if (!closed) {
    storage.closed.delete(id);
    // At once, because a link may be waiting to scroll to what is inside.
    if (closedBodiesKey.getState(editor.state)?.closed.has(id)) refresh(editor);
    return;
  }
  storage.closed.add(id);
  // A page may have hundreds of them, all drawn at the same time.
  queueMicrotask(() => {
    if (
      !editor.isDestroyed &&
      storage.closed.has(id) &&
      !closedBodiesKey.getState(editor.state)?.closed.has(id)
    )
      refresh(editor);
  });
};

const hideBodies = (
  doc: ProseMirrorNode,
  closed: ReadonlySet<string>
): DecorationSet => {
  if (closed.size === 0) return DecorationSet.empty;
  const decorations: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name === 'toggle' && closed.has(node.attrs.id))
      node.forEach((child, offset, index) => {
        const from = pos + 1 + offset;
        if (index > 0)
          decorations.push(
            Decoration.node(from, from + child.nodeSize, {
              hidden: 'until-found',
            })
          );
      });
    return !node.isTextblock;
  });
  return DecorationSet.create(doc, decorations);
};

/** The outermost closed toggle with this place in its body, as a depth. */
const closedAround = ($pos: ResolvedPos, closed: ReadonlySet<string>) => {
  for (let depth = 1; depth < $pos.depth; depth++) {
    const node = $pos.node(depth);
    if (
      node.type.name === 'toggle' &&
      closed.has(node.attrs.id) &&
      $pos.index(depth) > 0
    )
      return depth;
  }
  return null;
};

/**
 * Lets find in page look inside closed toggles, and opens the one with the
 * match. A browser that cannot do so leaves their content out.
 */
export const closedTogglesPlugin = (storage: ToggleStorage) => {
  let byArrow = false;
  return new Plugin<ClosedBodies>({
    key: closedBodiesKey,
    state: {
      init: () => ({ closed: new Set(), decorations: DecorationSet.empty }),
      apply(tr, previous) {
        const changed = tr.getMeta(closedBodiesKey);
        if (!changed && !tr.docChanged) return previous;
        const closed = changed ? new Set(storage.closed) : previous.closed;
        return { closed, decorations: hideBodies(tr.doc, closed) };
      },
    },
    // The browser moves the caret into content that it can find but not show.
    // So does replacing a selected block with a caret in the text before it.
    appendTransaction(transactions, old, state) {
      const { $anchor, $head, empty } = state.selection;
      if (
        (!byArrow && old.selection instanceof TextSelection) ||
        !(state.selection instanceof TextSelection) ||
        transactions.some((tr) => tr.docChanged)
      )
        return;
      const depth = closedAround(
        $head,
        closedBodiesKey.getState(state)?.closed ?? new Set()
      );
      if (depth === null) return;
      const forward = old.selection.head < $head.pos;
      const beyond =
        forward &&
        Selection.findFrom(state.doc.resolve($head.after(depth)), 1, true);
      const start = $head.start(depth);
      const target = beyond
        ? beyond.$from
        : state.doc.resolve(start + $head.node(depth).firstChild!.nodeSize - 1);
      return state.tr.setSelection(
        TextSelection.between(empty ? target : $anchor, target)
      );
    },
    props: {
      handleKeyDown(_, event) {
        byArrow = event.key.startsWith('Arrow');
        return false;
      },
      decorations(state) {
        return 'onbeforematch' in document.documentElement
          ? closedBodiesKey.getState(state)?.decorations
          : undefined;
      },
      handleDOMEvents: {
        mousedown() {
          byArrow = false;
          return false;
        },
        beforematch(_, event: Event) {
          if (event.target instanceof HTMLElement)
            revealEditorToggles(event.target);
          return false;
        },
      } as Record<string, (view: unknown, event: Event) => boolean>,
    },
  });
};
