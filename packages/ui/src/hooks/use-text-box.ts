import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type SyntheticEvent,
} from 'react';

import { mergeText, movePosition } from '@colanode/crdt';

type Box = HTMLInputElement | HTMLTextAreaElement;

interface Options {
  /** The text as it is stored now. */
  value: string;
  /** Gets the edit, to make it on the text that is stored by then. */
  onEdit: (edit: (current: string) => string) => void;
  /** What a text may hold in this box. */
  clean?: (text: string) => string;
}

/**
 * The props of a box for a text that others may change at the same time. The
 * cursor stays beside the same letters, and what others type waits while an
 * input method is converting, which it would break off.
 */
export const useTextBox = ({ value, onEdit, clean }: Options) => {
  // What the input method is working on, and the text it began with.
  const [converting, setConverting] = useState<{
    before: string;
    text: string;
  } | null>(null);
  const shown = converting?.text ?? value;
  // The box while somebody is in it, as it was at the last event.
  const seen = useRef<{
    box: Box;
    text: string;
    start: number;
    end: number;
  } | null>(null);

  const look = ({ currentTarget: box }: SyntheticEvent<Box>) => {
    seen.current = {
      box,
      text: box.value,
      start: box.selectionStart ?? 0,
      end: box.selectionEnd ?? 0,
    };
  };

  useLayoutEffect(() => {
    const last = seen.current;
    if (!last || converting || last.text === shown) return;
    const start = movePosition(last.text, shown, last.start);
    const end =
      last.end === last.start
        ? start
        : movePosition(last.text, shown, last.end);
    seen.current = { ...last, text: shown, start, end };
    last.box.setSelectionRange(start, end);
  }, [converting, shown]);

  const save = (before: string, typed: string) => {
    const after = clean ? clean(typed) : typed;
    if (after !== before)
      onEdit((current) => mergeText(current, before, after));
  };

  // A box that goes away while text is being converted keeps that text.
  const leave = useRef(() => {});
  useLayoutEffect(() => {
    leave.current = () => {
      if (converting) save(converting.before, converting.text);
    };
  });
  useEffect(() => () => leave.current(), []);

  return {
    value: shown,
    onFocus: look,
    onSelect: look,
    onBlur: () => {
      seen.current = null;
    },
    onChange: (event: ChangeEvent<Box>) => {
      look(event);
      const text = event.target.value;
      if (converting) setConverting({ ...converting, text });
      else save(shown, text);
    },
    onCompositionStart: () => setConverting({ before: shown, text: shown }),
    onCompositionEnd: (event: SyntheticEvent<Box>) => {
      look(event);
      if (converting) save(converting.before, event.currentTarget.value);
      setConverting(null);
    },
  };
};
