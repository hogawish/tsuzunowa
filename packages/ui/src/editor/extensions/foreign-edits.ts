import { DOMParser, type Node, type ParseOptions } from '@tiptap/pm/model';
import {
  type EditorState,
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import { Extension } from '@tiptap/react';

import {
  changeIn,
  readLine,
  placeInText,
  sameOffset,
  textOffset,
} from '@colanode/ui/lib/line-on-screen';

/** How long after a sign of input a change may still belong to it. */
const INPUT_MS = 250;
/** Redrawing the same place this often in this time, another tool insists. */
const REPEATS = 3;
/** The same in the whole page, for a tool that goes from place to place. */
const REPEATS_IN_PAGE = 20;
const REPEATS_MS = 10_000;

/** These move the caret, and are left to the browser. */
const MOVES = /^(Arrow|Home|End|Page)/;
/** Pressed alone, these do nothing yet. */
const MODIFIERS = ['Shift', 'Control', 'Alt', 'Meta'];
/** These write nothing, with or without others. */
const WRITES_NOTHING =
  /^(Arrow|Home|End|Page|Escape|F\d+$|Shift|Control|Alt|Meta|OS$|Fn|Hyper|Super|Symbol|.+Lock$|ContextMenu|Insert$|PrintScreen|Pause|Audio|Media|Browser|Launch|Brightness|Zenkaku|Hankaku|Eisu|KanjiMode|Alphanumeric|Hiragana|Katakana|Romaji|NonConvert)/;
/**
 * Whether a key may write, which not every keyboard and tool announces. In
 * doubt it does. A letter with Ctrl is a command: what those write is announced.
 */
const mayWrite = ({ key, ctrlKey, metaKey, altKey }: KeyboardEvent) =>
  !WRITES_NOTHING.test(key) &&
  !([...key].length === 1 && (ctrlKey || metaKey) && !altKey);
/** What is written for the browser, which would write it into changed text. */
const WRITES =
  /^(insertText|insertReplacementText|insertParagraph|insertLineBreak|delete(?!By|Composition))/;
/** Stands for one thing in a line that is not text. */
const THING = '￼';

/** Both ends of the selection on the screen. */
interface Ends {
  anchor: globalThis.Node | null;
  anchorAt: number;
  focus: globalThis.Node | null;
  focusAt: number;
}

const endsOnScreen = (view: EditorView): Ends | null => {
  const seen = view.dom.ownerDocument.getSelection();
  return (
    seen && {
      anchor: seen.anchorNode,
      anchorAt: seen.anchorOffset,
      focus: seen.focusNode,
      focusAt: seen.focusOffset,
    }
  );
};

const isSame = (a: Ends | null, b: Ends | null) =>
  !!a &&
  !!b &&
  a.anchor === b.anchor &&
  a.anchorAt === b.anchorAt &&
  a.focus === b.focus &&
  a.focusAt === b.focusAt;

interface Span {
  from: number;
  to: number;
}

/** The changed part of a document as it was before, and its end after that. */
const changeOf = (before: Node, after: Node) => {
  const from = before.content.findDiffStart(after.content);
  const end = before.content.findDiffEnd(after.content);
  if (from === null || !end) return null;
  // Where the same text is there twice, both ends can be before the start.
  const more = Math.max(0, from - Math.min(end.a, end.b));
  return { from, to: end.a + more, end: end.b + more };
};

const changedRange = (tr: Transaction): Span | null =>
  changeOf(tr.before, tr.doc);

/**
 * From the start of the block before the selection to the end of the one
 * after it: Backspace and Delete join them.
 */
const aroundSelection = (view: EditorView): Span => {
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
const caretLine = (view: EditorView): Span | null => {
  const { $from, $to } = view.state.selection;
  if (!view.hasFocus() || !$from.sameParent($to) || !$from.parent.isTextblock)
    return null;
  return { from: $from.start(), to: $from.end() };
};

const textOf = (line: Node) =>
  line.textBetween(0, line.content.size, '', THING);

/** Where a place on the screen is in the document, whatever a tool did. */
const placeOf = (
  view: EditorView,
  node: globalThis.Node,
  offset: number
): number | null => {
  if (!view.dom.contains(node)) return null;
  for (
    let at: globalThis.Node | null = node;
    at && at !== view.dom;
    at = at.parentNode
  ) {
    // Not every place that a tool made is one for the editor, and of a line it
    // may be told the place before it.
    const near = view.posAtDOM(at, 0);
    for (const pos of [near, near + 1]) {
      if (pos < 0 || pos > view.state.doc.content.size) continue;
      const $near = view.state.doc.resolve(pos);
      if (!$near.parent.isTextblock) continue;
      const line = view.nodeDOM($near.before());
      if (!line?.contains(node)) continue;
      const place = textOffset(line, node, offset);
      const text = textOf($near.parent);
      return $near.start() + sameOffset(readLine(line), text, place);
    }
  }
  return null;
};

/** The text of the editor itself in the line that begins here. */
const ownText = (view: EditorView, start: number, line: Node) => {
  const own: { node: globalThis.Node; text: string }[] = [];
  line.forEach(({ text }, offset) => {
    if (!text) return;
    const { node } = view.domAtPos(start + offset + 1, -1);
    if (node.nodeType === 3) own.push({ node, text });
  });
  return own;
};

/** Whether a tool changed the line that begins here. */
const isChanged = (view: EditorView, before: number, line: Node) => {
  const dom = view.nodeDOM(before);
  if (!dom) return false;
  return (
    readLine(dom) !== textOf(line) ||
    ownText(view, before + 1, line).some(
      ({ node, text }) => node.nodeValue !== text || !dom.contains(node)
    )
  );
};

/**
 * Tools cut the text of the editor into pieces. It gets back what was in it,
 * and what the tool made of it stays on the screen as a copy. The editor then
 * finds its own text, and does not put the caret into that of the tool.
 */
const setApart = (view: EditorView, start: number, line: Node) => {
  for (const { node, text } of ownText(view, start, line)) {
    if (node.nodeValue === text) continue;
    node.parentNode?.replaceChild(node.cloneNode(), node);
    node.nodeValue = text;
  }
};

const pluginKey = new PluginKey<number[]>('foreignEdits');

/**
 * The editor reads every change of the page on the screen as typing. Tools in
 * the browser change it too, and that would be saved for everyone. What no
 * input explains is not taken over, and the editor draws the text again.
 *
 * In doubt the change is taken over: losing typed text is worse.
 *
 * Some tools change the text back each time. Those are left to it: what they
 * show stays on the screen and is not read any more. What is typed then goes
 * into the document by itself, without a look at the screen.
 */
export const ForeignEditsExtension = Extension.create<
  object,
  { watch: { observer: MutationObserver; onChange: (text: boolean) => void } }
>({
  name: 'foreignEdits',
  addStorage() {
    // Observers are told in the order they were made. This one is made before
    // that of the editor.
    const watch = {
      observer: new MutationObserver((changes) =>
        watch.onChange(changes.some(({ type }) => type !== 'attributes'))
      ),
      onChange: (_text: boolean) => {},
    };
    return { watch };
  },
  addProseMirrorPlugins() {
    const { editor } = this;
    const { watch } = this.storage;
    const parser = DOMParser.fromSchema(editor.schema);

    let lastInput = -Infinity;
    // An input was announced, and no change has been read since.
    let expected = false;
    // The announcement, until the input it is about is over.
    let announced: Event | null = null;
    // The same for a key, which not every keyboard and tool announces.
    let pressed = false;
    // The change being read from the screen, if any.
    let reading: { expected: boolean; pressed: boolean } | null = null;
    let refusals: { block: number | null; at: number }[] = [];
    // A tool changes the text back each time it is drawn again.
    let insisting = false;
    // With such a tool: the selection as it was last put on the screen, and the
    // text that is being composed.
    let shown: Ends | null = null;
    let composed: Span | null = null;
    let composedText: string | null = null;
    let composedAnnounced = false;
    // The text of the line with the caret as a tool left it.
    let left: { line: globalThis.Node; text: string } | null = null;
    // The document that is on the screen.
    let drawn: Node | null = null;
    // While the editor handles it.
    let mouse: MouseEvent | null = null;
    // Where the button was pressed.
    let pressedAt: number | null = null;

    const isRecent = () => performance.now() - lastInput < INPUT_MS;
    const announce = (_: EditorView, event: Event) => {
      if (event.type === 'beforeinput') announced = event;
      lastInput = performance.now();
      expected = true;
      pressed = false;
      return false;
    };
    const press = () => {
      lastInput = performance.now();
      pressed = true;
    };
    const confirm = () => {
      // Not every keyboard and tool announces it.
      if (!isRecent() || !announced || announced.defaultPrevented) press();
      announced = null;
      return false;
    };
    /** The editor dealt with it, so the browser writes nothing. */
    const afterEvent = (event: Event) => {
      if (event.defaultPrevented) expected = pressed = false;
    };

    // Only changes on the screen are read with this. Pasted content is not.
    const screenParser: DOMParser = Object.create(parser, {
      parse: {
        value: (dom: globalThis.Node, parseOptions?: ParseOptions) => {
          const read = { expected, pressed };
          reading = read;
          expected = pressed = false;
          // The change is dispatched before this runs.
          queueMicrotask(() => {
            if (reading !== read) return;
            reading = null;
            // Nothing to save, and yet the editor draws it again: a tool that
            // only wraps words would never end. Typing can do that now and then.
            if (!editor.view.composing && !isRecent()) countRefusal(null);
          });
          return parser.parse(dom, parseOptions);
        },
      },
    });

    const isInput = (
      view: EditorView,
      { from, to }: Span,
      read: { expected: boolean; pressed: boolean }
    ) => {
      if (insisting) return false;
      const lies = (span: Span | null) =>
        !!span && from >= span.from && to <= span.to;
      if (isRecent())
        return read.expected || (read.pressed && lies(aroundSelection(view)));
      // Some tools correct a word without a sign of input. One that was refused
      // there before is not such a tool.
      const block = blockAt(view, from);
      return (
        !view.composing &&
        lies(caretLine(view)) &&
        !recentRefusals().some((refusal) => refusal.block === block)
      );
    };

    const blockAt = (view: EditorView, pos: number) =>
      view.state.doc.resolve(pos).index(0);

    const recentRefusals = () =>
      refusals.filter(({ at }) => performance.now() - at < REPEATS_MS);

    /** Null for a change that was none to the document. */
    const countRefusal = (from: number | null) => {
      const at = performance.now();
      const block = from === null ? null : blockAt(editor.view, from);
      refusals = [...recentRefusals(), { block, at }];
      insisting ||=
        // Drawn again, the text being composed would be cut short.
        (from !== null &&
          composed !== null &&
          from >= composed.from - 1 &&
          from <= composed.to + 1) ||
        refusals.length >= REPEATS_IN_PAGE ||
        (block !== null &&
          refusals.filter((refusal) => refusal.block === block).length >=
            REPEATS);
      if (insisting) refusals = [];
    };

    const allowEditing = (view: EditorView) => {
      view.editable = editor.options.editable;
    };

    // Runs before the editor looks at the same changes. It looks at none while
    // it cannot be edited.
    const skipChanges = (view: EditorView, text: boolean) => {
      if (!insisting || !view.editable) return;
      view.editable = false;
      const changed =
        text &&
        !composed &&
        !view.composing &&
        changedLines(view.state).length > 0;
      const moved =
        changed && view.dom.ownerDocument.activeElement === view.dom;
      // The tool moved the caret with the text. Nothing is to look at that.
      if (moved) view.dom.ownerDocument.getSelection()?.removeAllRanges();
      queueMicrotask(() => {
        allowEditing(view);
        if (view.isDestroyed) return;
        if (changed) setLinesApart(view);
        if (moved) showSelection(view);
        remember(view);
      });
    };

    const remember = (view: EditorView) => {
      const { $head } = view.state.selection;
      const line = $head.parent.isTextblock && view.nodeDOM($head.before());
      left = line ? { line, text: readLine(line) } : null;
    };

    /** Puts the caret where it is in the document, in lines a tool changed. */
    const showSelection = (view: EditorView) => {
      const { $anchor, $head } = view.state.selection;
      const [anchor, head] = [$anchor, $head].map(($end) => {
        if (!$end.parent.isTextblock) return null;
        const line = view.nodeDOM($end.before());
        if (!line) return null;
        const text = textOf($end.parent);
        return placeInText(
          line,
          sameOffset(text, readLine(line), $end.parentOffset)
        );
      });
      const screen = view.dom.ownerDocument.getSelection();
      if (!screen || !anchor || !head) return;
      screen.setBaseAndExtent(
        anchor.node,
        anchor.offset,
        head.node,
        head.offset
      );
      shown = endsOnScreen(view);
    };

    /** The lines the selection ends in that a tool changed. */
    const changedLines = ({ selection }: Pick<EditorState, 'selection'>) => {
      const { view } = editor;
      const ends = selection.empty
        ? [selection.$head]
        : [selection.$anchor, selection.$head];
      return ends.filter(
        ($end) =>
          $end.parent.isTextblock && isChanged(view, $end.before(), $end.parent)
      );
    };

    const setLinesApart = (view: EditorView) => {
      for (const $end of changedLines(view.state))
        setApart(view, $end.start(), $end.parent);
    };

    /**
     * The editor is about to draw a document, and then to put its selection on
     * the screen. In a line that is in pieces it would fail halfway: nothing
     * more would be read from the screen. So it finds its own text in all the
     * lines it needs, which are those that change and those the selection is in.
     */
    const prepareLines = (
      view: EditorView,
      before: Node,
      { doc, selection }: EditorState
    ) => {
      const change = before === doc ? null : changeOf(before, doc);
      const setLinesIn = (from: number, to: number) =>
        before.nodesBetween(
          Math.max(0, from),
          Math.min(before.content.size, to),
          (node, pos) => {
            if (node.isTextblock) setApart(view, pos + 1, node);
          }
        );
      if (change) setLinesIn(change.from - 1, change.to + 1);
      // The caret is in the text being composed, which is left alone.
      if (composed) return;
      for (const { pos } of [selection.$anchor, selection.$head]) {
        const place =
          change && pos >= change.end ? pos - change.end + change.to : pos;
        setLinesIn(place - 1, place + 1);
      }
    };

    /** Draws them as they are in the document. */
    const drawLines = (view: EditorView) => {
      const lines = changedLines(view.state);
      if (!lines.length) return;
      setLinesApart(view);
      // Something new in a line has the editor go through all of it.
      const mark = (ends: number[]) =>
        view.dispatch(view.state.tr.setMeta(pluginKey, ends));
      mark(lines.map(($end) => $end.end()));
      mark([]);
    };

    /**
     * The selection the person made on the screen, as one of the document.
     * Null where the editor can tell that by itself.
     */
    const selectionSeen = (view: EditorView) => {
      const ends = endsOnScreen(view);
      if (!ends?.anchor || !ends.focus) return null;
      const { state } = view;
      const isOff = changedLines(state).length > 0;
      if (isOff && isSame(ends, shown)) return state.selection;
      const anchor = placeOf(view, ends.anchor, ends.anchorAt);
      const head = placeOf(view, ends.focus, ends.focusAt);
      if (anchor === null || head === null) return null;
      const selection = TextSelection.create(state.doc, anchor, head);
      return isOff || changedLines({ selection }).length ? selection : null;
    };

    const placeUnder = (view: EditorView, { clientX, clientY }: MouseEvent) => {
      const { ownerDocument } = view.dom;
      const at = ownerDocument.caretPositionFromPoint?.(clientX, clientY);
      return at ? placeOf(view, at.offsetNode, at.offset) : null;
    };

    /** The editor looks for the letter under the mouse in its own text. */
    const afterMouse = (view: EditorView, event: MouseEvent) => {
      mouse = null;
      if (event.type === 'mousedown')
        pressedAt =
          insisting && event.button === 0 && !event.shiftKey
            ? placeUnder(view, event)
            : null;
      if (event.type !== 'mousemove' || pressedAt === null) return;
      const { state } = view;
      const place = event.buttons === 1 ? placeUnder(view, event) : null;
      if (place === null) return;
      const selection = TextSelection.create(state.doc, pressedAt, place);
      if (!selection.eq(state.selection) && changedLines({ selection }).length)
        view.dispatch(state.tr.setSelection(selection));
    };

    /** Whether that was needed. */
    const readSelection = (view: EditorView) => {
      if (!insisting || !view.hasFocus()) return false;
      // The caret is in the text being composed, which is not in the document.
      if (composed) return true;
      if (view.composing) return false;
      const selection = selectionSeen(view);
      if (!selection) return false;
      if (!selection.eq(view.state.selection))
        view.dispatch(view.state.tr.setSelection(selection));
      return true;
    };

    const pressKey = (view: EditorView, key: string, shiftKey = false) => {
      const event = new KeyboardEvent('keydown', { key, shiftKey });
      return !!view.someProp('handleKeyDown', (handle) => handle(view, event));
    };

    /** The part of the document an input is about to replace. */
    const target = (view: EditorView, event: InputEvent): Span => {
      const { $from, from, to, empty } = view.state.selection;
      const { inputType } = event;
      const range = event.getTargetRanges?.()[0];
      if (inputType.startsWith('delete') && !empty) return { from, to };
      if (/^deleteContent(Back|For)ward$/.test(inputType)) {
        const back = inputType === 'deleteContentBackward';
        const text = textOf($from.parent);
        const { parentOffset } = $from;
        const letters = [
          ...new Intl.Segmenter().segment(
            back ? text.slice(0, parentOffset) : text.slice(parentOffset)
          ),
        ];
        const length = letters.at(back ? -1 : 0)?.segment.length ?? 0;
        return back ? { from: from - length, to } : { from, to: to + length };
      }
      if (!range || range.collapsed || !empty) return { from, to };
      const start = placeOf(view, range.startContainer, range.startOffset);
      const end = placeOf(view, range.endContainer, range.endOffset);
      if (start === null || end === null || start > end) return { from, to };
      return { from: start, to: end };
    };

    const write = (view: EditorView, { from, to }: Span, text: string) => {
      const plain = () =>
        text
          ? view.state.tr.insertText(text, from, to)
          : view.state.tr.delete(from, to);
      if (
        !text ||
        !view.someProp('handleTextInput', (handle) =>
          handle(view, from, to, text, plain)
        )
      ) {
        const tr = plain();
        const $end = tr.doc.resolve(tr.mapping.map(to));
        view.dispatch(tr.setSelection(TextSelection.near($end, -1)));
      }
      view.dispatch(view.state.tr.scrollIntoView());
      expected = pressed = false;
    };

    const isOurs = (view: EditorView, event: Event) =>
      insisting && view.editable && event.target === view.dom;

    const beforeInput = (view: EditorView, event: InputEvent) => {
      if (event.target !== view.dom) return;
      const { inputType } = event;
      if (!composed) readSelection(view);
      if (inputType === 'insertCompositionText') {
        const span = target(view, event);
        // Finished text can be composed again, which is not where the caret is.
        if (!composed || (!composedAnnounced && span.to > span.from))
          composed = span;
        composedAnnounced = true;
        composedText = event.data ?? '';
        return;
      }
      if (!isOurs(view, event)) return;
      if (!WRITES.test(inputType) || !event.cancelable) return;
      const isText = /Text$/.test(inputType);
      const text = isText
        ? (event.data ?? event.dataTransfer?.getData('text/plain'))
        : '';
      if (text === undefined) return;
      // A tool can end the composing, and the text comes like any other.
      const span = composed ?? target(view, event);
      composed = null;
      event.preventDefault();
      drawLines(view);
      if (inputType === 'insertParagraph') pressKey(view, 'Enter');
      else if (inputType === 'insertLineBreak') pressKey(view, 'Enter', true);
      else if (text || span.to > span.from) write(view, span, text);
      else pressKey(view, /Forward/.test(inputType) ? 'Delete' : 'Backspace');
    };

    /** Some tools write for the person without announcing it. */
    const afterInput = (view: EditorView, event: Event) => {
      if (!isOurs(view, event) || composed || view.composing || !left) return;
      const now = readLine(left.line);
      const { $head } = view.state.selection;
      if (now === left.text || view.nodeDOM($head.before()) !== left.line)
        return;
      const text = textOf($head.parent);
      const change = changeIn(left.text, now);
      const start = $head.start();
      const from = start + sameOffset(left.text, text, change.from);
      const to = start + sameOffset(left.text, text, change.to);
      drawLines(view);
      write(view, { from, to: Math.max(from, to) }, change.text);
    };

    const beginComposing = (view: EditorView) => {
      readSelection(view);
      composedText = null;
      composedAnnounced = false;
      // The browser takes selected text away before the first letter.
      const { from, to } = view.state.selection;
      composed = { from, to };
    };

    const endComposing = (view: EditorView, text: string | null) => {
      const span = composed;
      composed = null;
      if (!span || text === null || !insisting || !view.editable) return;
      drawLines(view);
      if (text || span.to > span.from) write(view, span, text);
      drawLines(view);
    };

    const keyDown = (view: EditorView, event: KeyboardEvent) => {
      if (!isOurs(view, event) || event.isComposing) return;
      if (composed && event.keyCode !== 229) endComposing(view, composedText);
      if (view.composing) return;
      if (MODIFIERS.includes(event.key)) return;
      readSelection(view);
      // The keys the editor handles start from here, not from the screen.
      if (!MOVES.test(event.key)) drawLines(view);
    };

    return [
      new Plugin<number[]>({
        key: pluginKey,
        state: {
          init: () => [],
          apply: (tr, ends) =>
            tr.getMeta(pluginKey) ?? ends.map((end) => tr.mapping.map(end)),
        },
        view: (view) => {
          drawn = view.state.doc;
          watch.onChange = (text) => skipChanges(view, text);
          // Made after that of the editor, and so told right after it. A page
          // drawn while it cannot be edited would stay that way.
          const after = new MutationObserver(() => allowEditing(view));
          for (const observer of [watch.observer, after])
            observer.observe(view.dom, {
              childList: true,
              characterData: true,
              attributes: true,
              subtree: true,
            });
          const listen = <T extends Event>(
            on: EventTarget,
            type: string,
            listener: (event: T) => void,
            capture = true
          ) => {
            on.addEventListener(type, listener as EventListener, capture);
            return () =>
              on.removeEventListener(type, listener as EventListener, capture);
          };
          const page = view.dom.ownerDocument.defaultView ?? window;
          const stops = [
            listen<InputEvent>(view.dom, 'beforeinput', (event) =>
              beforeInput(view, event)
            ),
            listen(view.dom, 'compositionstart', (event) => {
              if (event.target === view.dom) beginComposing(view);
            }),
            listen<CompositionEvent>(view.dom, 'compositionupdate', (event) => {
              if (composed) composedText = event.data;
            }),
            listen(view.dom, 'input', (event) => afterInput(view, event)),
            listen<KeyboardEvent>(view.dom, 'keydown', (event) =>
              keyDown(view, event)
            ),
            // The editor deals with them first.
            listen(view.dom, 'keydown', afterEvent, false),
            listen(view.dom, 'beforeinput', afterEvent, false),
            // The editor ends the composition first.
            listen<CompositionEvent>(
              view.dom,
              'compositionend',
              (event) => endComposing(view, event.data || composedText),
              false
            ),
            ...['mousedown', 'mousemove', 'mouseup'].flatMap((type) => [
              listen<MouseEvent>(page, type, (event) => {
                mouse = event;
              }),
              listen<MouseEvent>(
                page,
                type,
                (event) => afterMouse(view, event),
                false
              ),
            ]),
            listen(page, 'selectionchange', (event) => {
              if (readSelection(view)) event.stopPropagation();
            }),
          ];
          return {
            // A line that is entered is drawn again.
            update: (_, before) => {
              if (!insisting || composed || view.composing) return;
              remember(view);
              if (
                !before.selection.eq(view.state.selection) ||
                before.doc !== view.state.doc
              )
                drawLines(view);
            },
            destroy: () => {
              watch.observer.disconnect();
              after.disconnect();
              for (const stop of stops) stop();
            },
          };
        },
        props: {
          domParser: screenParser,
          decorations: (state) => {
            // Asked for right before the editor draws.
            if (insisting && drawn) prepareLines(editor.view, drawn, state);
            drawn = state.doc;
            const ends = pluginKey.getState(state);
            if (!ends?.length) return null;
            return DecorationSet.create(
              state.doc,
              ends.map((end) =>
                Decoration.widget(end, () => document.createElement('span'), {
                  side: 1,
                })
              )
            );
          },
          createSelectionBetween: (view, $anchor, $head) => {
            const { doc } = view.state;
            if (!insisting || $anchor.doc !== doc) return null;
            if (mouse) {
              if ($anchor.pos !== $head.pos) return null;
              const place = placeUnder(view, mouse);
              return place === null ? null : TextSelection.create(doc, place);
            }
            // It reads the selection from the screen.
            if (composed) return view.state.selection;
            const selection = selectionSeen(view);
            // After this it puts that where it would be in its own text.
            if (selection && !view.composing)
              queueMicrotask(() => {
                if (!view.isDestroyed && changedLines(view.state).length)
                  showSelection(view);
              });
            return selection;
          },
          handleDOMEvents: {
            beforeinput: announce,
            compositionstart: announce,
            compositionupdate: announce,
            compositionend: announce,
            input: confirm,
            keydown: (_, event) => {
              if (mayWrite(event)) press();
              return false;
            },
          },
        },
        filterTransaction: (tr) => {
          const { view } = editor;
          if (!tr.docChanged) return true;
          const read = reading;
          reading = null;
          const range = changedRange(tr);
          if (!range) return true;
          if (read && !isInput(view, range, read)) {
            countRefusal(range.from);
            return false;
          }
          if (composed) {
            // What is read is the text being composed. The rest is by others.
            const from = tr.mapping.map(composed.from, read ? -1 : 1);
            const to = tr.mapping.map(composed.to, read ? 1 : -1);
            composed = { from, to: Math.max(from, to) };
          }
          return true;
        },
      }),
    ];
  },
});
