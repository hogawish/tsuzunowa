import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { onLeaving } from '@colanode/ui/lib/leaving';

interface Draft<T> {
  text: string;
  /** The value the person started from. */
  before: T;
}

/**
 * What is typed into a box that saves when it is left. The page or the box can
 * go away without the box being left, and then it is saved as well.
 */
export const useDraft = <T>(onSave: (text: string, before: T) => void) => {
  const [draft, setDraft] = useState<Draft<T> | null>(null);
  // Leaving a page has several signs, and they come before the next render.
  const held = useRef(draft);

  const hold = (next: Draft<T> | null) => {
    held.current = next;
    setDraft(next);
  };
  const save = () => {
    const last = held.current;
    if (!last) return;
    hold(null);
    onSave(last.text, last.before);
  };

  const latest = useRef(save);
  useLayoutEffect(() => {
    latest.current = save;
  });
  const isTyping = draft !== null;
  useEffect(() => {
    if (isTyping) return onLeaving(() => latest.current());
  }, [isTyping]);
  useEffect(() => () => latest.current(), []);

  return {
    text: draft?.text ?? null,
    type: (text: string, current: T) =>
      hold({ text, before: held.current ? held.current.before : current }),
    save,
    drop: () => hold(null),
  };
};
