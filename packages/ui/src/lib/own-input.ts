import type { ChangeEvent } from 'react';

type Box = HTMLInputElement | HTMLTextAreaElement;

const signsOfPerson = [
  'pointerdown',
  'keydown',
  'beforeinput',
  'compositionstart',
  'blur',
];
/** Boxes the app put the cursor in, that nobody has used since. */
const unused = new WeakSet<Box>();

/** Puts the cursor in a box without anybody having asked for that box. */
export const focusUnasked = (box: Box) => {
  box.focus();
  unused.add(box);
  const use = (event: Event) => {
    if (!event.isTrusted) return;
    unused.delete(box);
    for (const sign of signsOfPerson) box.removeEventListener(sign, use);
  };
  for (const sign of signsOfPerson) box.addEventListener(sign, use);
};

/**
 * Whether a change of a box can be the person's. Extensions and forms that are
 * filled in change boxes nobody is in, and that must not be saved. In a box
 * somebody is in it cannot be told from a correction they chose, and counts.
 */
export const isOwnInput = ({
  nativeEvent,
  currentTarget: box,
}: ChangeEvent<Box>) => {
  if (box.ownerDocument.activeElement === box)
    return nativeEvent.isTrusted || !unused.has(box);
  // Text can be dragged into a box that has no cursor yet.
  return (
    nativeEvent.isTrusted &&
    (nativeEvent as InputEvent).inputType === 'insertFromDrop'
  );
};
