import { TextSelection, Plugin } from '@tiptap/pm/state';
import { Extension } from '@tiptap/react';

const INSERTS = ['insertText', 'insertReplacementText'];
/** Cut and dropped text are taken care of by the editor. */
const DELETES = /^delete(?!By|Composition)/;

/**
 * Text from a menu, a dictation or a list of emoji is written by the browser.
 * With several blocks selected it would take these off the screen by itself,
 * also those that React draws and has to find there later. The editor replaces
 * them instead, as it does for a key.
 */
export const ReplaceAcrossBlocksExtension = Extension.create({
  name: 'replaceAcrossBlocks',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        props: {
          handleDOMEvents: {
            beforeinput: (view, event) => {
              const { selection } = view.state;
              const { $from, $to, from, to } = selection;
              const isInsert = INSERTS.includes(event.inputType);
              if (
                event.target !== view.dom ||
                !event.cancelable ||
                !view.editable ||
                view.composing ||
                (selection instanceof TextSelection && $from.sameParent($to)) ||
                !(isInsert || DELETES.test(event.inputType))
              )
                return false;

              const text = isInsert
                ? (event.data ?? event.dataTransfer?.getData('text/plain'))
                : '';
              if (isInsert && !text) return false;
              event.preventDefault();
              const replace = () =>
                text
                  ? view.state.tr.insertText(text)
                  : view.state.tr.deleteSelection();
              if (
                !text ||
                !view.someProp('handleTextInput', (handle) =>
                  handle(view, from, to, text, replace)
                )
              )
                view.dispatch(replace().scrollIntoView());
              return true;
            },
          },
        },
      }),
    ];
  },
});
