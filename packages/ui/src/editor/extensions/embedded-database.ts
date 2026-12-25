import { Extension } from '@tiptap/core';
import { Plugin, Selection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';

// With Shift, a click extends the selection made in the page.
const isExtending = (view: EditorView, event: MouseEvent) =>
  event.shiftKey && view.hasFocus();

const isInEmbeddedDatabase = (target: EventTarget | null) =>
  target instanceof Element && !!target.closest('[data-embedded-database]');

/**
 * Set on the outer element of a database drawn in the page. Being focusable
 * keeps a click on its blank space from putting the focus, and with it the
 * next key, into the text of the page.
 */
export const embeddedDatabaseProps = {
  'data-embedded-database': '',
  tabIndex: -1,
};

/**
 * A database drawn in the page is used in place, so a click in it is meant for
 * its cells and buttons and does not select its block. The block handle, a
 * selection across blocks and the keyboard still select it.
 */
export const EmbeddedDatabaseExtension = Extension.create({
  name: 'embeddedDatabase',
  // Ahead of whatever acts on the clipboard.
  priority: 1700,

  addProseMirrorPlugins() {
    // With the focus in a database, the editor's selection is not what a
    // person means to copy or replace.
    const leaveToBrowser = () => isInEmbeddedDatabase(document.activeElement);

    return [
      new Plugin({
        props: {
          handleDOMEvents: {
            mousedown: (view, event) =>
              isInEmbeddedDatabase(event.target) && !isExtending(view, event),
            copy: leaveToBrowser,
            cut: leaveToBrowser,
            paste: leaveToBrowser,
          },
        },
        view: (view: EditorView) => {
          // Cells and buttons keep their events from the editor's handlers,
          // so this listens on the element itself. The focus alone is not
          // enough: a browser leaves it in the page on a click inside the
          // selected text.
          const dropSelection = (event: Event) => {
            const { selection, tr } = view.state;
            if (
              selection.empty ||
              !isInEmbeddedDatabase(event.target) ||
              (event instanceof MouseEvent && isExtending(view, event))
            )
              return;
            const caret =
              Selection.findFrom(selection.$from, -1, true) ??
              Selection.findFrom(selection.$from, 1, true);
            if (caret) view.dispatch(tr.setSelection(caret));
          };
          // With the focus on blank space or a button, undo means the page.
          // Left to the browser, it changes the text behind the editor's back.
          const undoInPage = (event: KeyboardEvent) => {
            if (
              !(event.ctrlKey || event.metaKey) ||
              !['z', 'y'].includes(event.key.toLowerCase()) ||
              !isInEmbeddedDatabase(event.target) ||
              (event.target as Element).matches('input, textarea')
            )
              return;
            event.preventDefault();
            view.someProp('handleKeyDown', (handle) => handle(view, event));
          };
          view.dom.addEventListener('keydown', undoInPage);
          view.dom.addEventListener('mousedown', dropSelection, true);
          view.dom.addEventListener('focusin', dropSelection);
          return {
            destroy: () => {
              view.dom.removeEventListener('keydown', undoInPage);
              view.dom.removeEventListener('mousedown', dropSelection, true);
              view.dom.removeEventListener('focusin', dropSelection);
            },
          };
        },
      }),
    ];
  },
});
