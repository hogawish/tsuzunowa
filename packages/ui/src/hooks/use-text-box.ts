import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type SyntheticEvent,
} from 'react';

import { changeSamePlace, mergeText, movePosition } from '@colanode/crdt';
import { onLeaving } from '@colanode/ui/lib/leaving';
import { isOwnInput } from '@colanode/ui/lib/own-input';

type Box = HTMLInputElement | HTMLTextAreaElement;

/** How long somebody who stopped typing may be about to go on. */
const PAUSE = 3000;

/** What the input method is working on, and the text it began with. */
type Conversion = { before: string; text: string };

/** What was typed since the last long pause, and the text without it. */
type Typed = { before: string; text: string };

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
 * input method is converting, which it would break off. While somebody types,
 * a text that replaces what they typed waits as well: the next letter would
 * end up in it.
 */
export const useTextBox = ({ value, onEdit, clean }: Options) => {
  const [converting, setShownConversion] = useState<Conversion | null>(null);
  // Leaving a page has several signs, and they come before the next render.
  const held = useRef<Conversion | null>(null);
  const setConverting = (next: Conversion | null) => {
    held.current = next;
    setShownConversion(next);
  };
  const [typed, setTyped] = useState<Typed | null>(null);
  useEffect(() => {
    if (!typed) return;
    const timer = setTimeout(() => setTyped(null), PAUSE);
    return () => clearTimeout(timer);
  }, [typed]);
  const isReplaced =
    typed !== null &&
    value !== typed.text &&
    changeSamePlace(typed.text, value, typed.before);
  const shown = converting?.text ?? (isReplaced ? typed.text : value);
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
    return after;
  };

  const saveTyped = (before: string, text: string) => {
    const after = save(before, text);
    setTyped({
      // What others wrote in other places since is not typed here.
      before: typed ? mergeText(before, typed.text, typed.before) : before,
      text: after,
    });
  };

  // A box or a page that goes away while text is being converted keeps it.
  const leave = useRef(() => {});
  useLayoutEffect(() => {
    leave.current = () => {
      if (!held.current) return;
      const { before, text } = held.current;
      // Whoever comes back goes on from what was saved.
      setConverting({ before: save(before, text), text });
    };
  });
  const isConverting = converting !== null;
  useEffect(() => {
    if (isConverting) return onLeaving(() => leave.current());
  }, [isConverting]);
  useEffect(() => () => leave.current(), []);

  return {
    value: shown,
    onFocus: look,
    onSelect: look,
    onBlur: () => {
      seen.current = null;
      setTyped(null);
    },
    onChange: (event: ChangeEvent<Box>) => {
      if (!isOwnInput(event)) return;
      look(event);
      const text = event.target.value;
      if (held.current) setConverting({ ...held.current, text });
      else saveTyped(shown, text);
    },
    onCompositionStart: () => setConverting({ before: shown, text: shown }),
    onCompositionEnd: (event: SyntheticEvent<Box>) => {
      look(event);
      if (held.current)
        saveTyped(held.current.before, event.currentTarget.value);
      setConverting(null);
    },
  };
};
