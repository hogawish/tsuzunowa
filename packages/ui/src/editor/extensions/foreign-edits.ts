import { DOMParser, type Node, type ParseOptions } from '@tiptap/pm/model';
import { Plugin, PluginKey, type Transaction } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { type Editor, Extension } from '@tiptap/react';

/** How long after a sign of input a change may still belong to it. */
const INPUT_MS = 250;
/** Redrawing the same place this often in this time, another tool insists. */
const REPEATS = 3;
/** The same in the whole page, for a tool that goes from place to place. */
const REPEATS_IN_PAGE = 100;
const REPEATS_MS = 10_000;

/** The changed part of the document as it was before. */
const changedRange = (tr: Transaction) => {
  const from = tr.before.content.findDiffStart(tr.doc.content);
  if (from === null) return null;
  const end = tr.before.content.findDiffEnd(tr.doc.content);
  return { from, to: Math.max(from, end?.a ?? from) };
};

/**
 * From the start of the block before the selection to the end of the one
 * after it: Backspace and Delete join them.
 */
const aroundSelection = (view: EditorView) => {
  const { doc, selection } = view.state;
  const first = Math.max(0, selection.$from.index(0) - 1);
  const last = selection.$to.index(0) + 1;
  let from = 0;
  let to = 0;
  doc.forEach((node: Node, offset, index) => {
    if (index === first) from = offset;
    if (index <= last) to = offset + node.nodeSize;
  });
  return { from, to };
};

/** The text of the line with the caret, while the page has the focus. */
const caretLine = (view: EditorView) => {
  const { $from, $to } = view.state.selection;
  if (!view.hasFocus() || !$from.sameParent($to) || !$from.parent.isTextblock)
    return null;
  return { from: $from.start(), to: $from.end() };
};

/**
 * The editor reads every change of the page on the screen as typing. Tools in
 * the browser change it too, and that would be saved for everyone. What no
 * input explains is not taken over, and the editor draws the text again.
 *
 * In doubt the change is taken over: losing typed text is worse.
 */
export const ForeignEditsExtension = Extension.create<{
  /** Editing was stopped, as something keeps changing the text back. */
  onPause: () => void;
}>({
  name: 'foreignEdits',
  addOptions() {
    return { onPause: () => {} };
  },
  addProseMirrorPlugins() {
    const { editor, options } = this;
    const parser = DOMParser.fromSchema(editor.schema);

    let lastInput = -Infinity;
    // An input was announced, and no change has been read since.
    let expected = false;
    // The change being read from the screen, if any.
    let reading: { expected: boolean } | null = null;
    let refusals: { block: number; at: number }[] = [];

    const announce = () => {
      lastInput = performance.now();
      expected = true;
      return false;
    };
    const confirm = () => {
      lastInput = performance.now();
      return false;
    };

    // Only changes on the screen are read with this. Pasted content is not.
    const screenParser: DOMParser = Object.create(parser, {
      parse: {
        value: (dom: globalThis.Node, parseOptions?: ParseOptions) => {
          const read = { expected };
          reading = read;
          expected = false;
          // The change is dispatched before this runs.
          queueMicrotask(() => {
            if (reading === read) reading = null;
          });
          return parser.parse(dom, parseOptions);
        },
      },
    });

    const isInput = (
      view: EditorView,
      { from, to }: { from: number; to: number },
      wasExpected: boolean
    ) => {
      const lies = (place: { from: number; to: number } | null) =>
        !!place && from >= place.from && to <= place.to;
      const recent = performance.now() - lastInput < INPUT_MS;
      return (
        (recent && wasExpected) ||
        ((recent || view.composing) && lies(aroundSelection(view))) ||
        // Some tools correct a word without a sign of input.
        lies(caretLine(view))
      );
    };

    const countRefusal = (view: EditorView, from: number) => {
      const at = performance.now();
      const block = view.state.doc.resolve(from).index(0);
      refusals = refusals.filter((refusal) => at - refusal.at < REPEATS_MS);
      refusals.push({ block, at });
      const here = refusals.filter((refusal) => refusal.block === block);
      const insists =
        refusals.length >= REPEATS_IN_PAGE ||
        // Stopped in the middle, the text being composed would be cut short.
        (here.length >= REPEATS && !view.composing);
      if (!insists) return;
      refusals = [];
      queueMicrotask(() => {
        if (editor.isDestroyed || !editor.isEditable) return;
        editor.setEditable(false, false);
        options.onPause();
      });
    };

    return [
      new Plugin({
        key: new PluginKey('foreignEdits'),
        props: {
          domParser: screenParser,
          handleDOMEvents: {
            beforeinput: announce,
            compositionstart: announce,
            compositionupdate: announce,
            compositionend: announce,
            input: confirm,
            // Not every keyboard and tool announces what it writes.
            keydown: confirm,
          },
        },
        filterTransaction: (tr) => {
          if (!reading || !tr.docChanged) return true;
          const read = reading;
          reading = null;
          const range = changedRange(tr);
          const { view } = editor;
          if (!range || isInput(view, range, read.expected)) return true;
          countRefusal(view, range.from);
          return false;
        },
      }),
    ];
  },
});

/** Draws the whole text again: tools were free to change it meanwhile. */
export const redrawText = (editor: Editor) => {
  if (!editor.isDestroyed) editor.createNodeViews();
};
