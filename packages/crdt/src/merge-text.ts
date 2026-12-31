import { diffChars } from 'diff';
import * as Y from 'yjs';

// Texts that have less in common than this are replaced where they differ.
// Looking for the shortest way between them would take too long.
const MAX_EDITS = 1000;

const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** Text that stays, or a place where something goes and something comes. */
type Part = { same: string } | { removed: string; added: string };

const isSame = (part: Part | undefined): part is { same: string } =>
  !!part && 'same' in part;

/** One change, where the two texts begin and end alike. */
const compareEnds = (before: string, after: string): Part[] => {
  const shorter = Math.min(before.length, after.length);
  let start = 0;
  while (start < shorter && before[start] === after[start]) start++;
  if (
    start > 0 &&
    (isLowSurrogate(before.charCodeAt(start)) ||
      isLowSurrogate(after.charCodeAt(start)))
  )
    start--;
  let end = 0;
  while (
    end < shorter - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  )
    end++;
  if (end > 0 && isLowSurrogate(before.charCodeAt(before.length - end))) end--;
  return [
    { same: before.slice(0, start) },
    {
      removed: before.slice(start, before.length - end),
      added: after.slice(start, after.length - end),
    },
    { same: before.slice(before.length - end) },
  ];
};

const compare = (before: string, after: string): Part[] => {
  const found = diffChars(before, after, { maxEditLength: MAX_EDITS });
  if (!found) return compareEnds(before, after);

  const parts: Part[] = [];
  for (const { added, removed, value } of found) {
    const last = parts.at(-1);
    if (!added && !removed) parts.push({ same: value });
    else if (last && !isSame(last)) last[added ? 'added' : 'removed'] += value;
    else
      parts.push({ removed: removed ? value : '', added: added ? value : '' });
  }

  // A word typed over another one can share a letter or two with it. Those are
  // not what is left of the old word, and would end up among other letters.
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index];
    if (!isSame(part) || part.same.length > 3) continue;
    const beside = [parts[index - 1], parts[index + 1]].map((change) =>
      change && !isSame(change) ? change : { removed: '', added: '' }
    ) as [
      { removed: string; added: string },
      { removed: string; added: string },
    ];
    const [left, right] = beside;
    if (
      left.removed.length + right.removed.length <= part.same.length ||
      !(left.added || right.added)
    )
      continue;
    const from = Math.max(index - 1, 0);
    parts.splice(from, index + 2 - from, {
      removed: left.removed + part.same + right.removed,
      added: left.added + part.same + right.added,
    });
    // The larger change may take in what was looked at before.
    index = Math.max(from - 2, -1);
  }
  return parts;
};

const write = (text: Y.Text, after: string) => {
  let index = 0;
  for (const part of compare(text.toString(), after)) {
    if (isSame(part)) {
      index += part.same.length;
      continue;
    }
    if (part.removed) text.delete(index, part.removed.length);
    if (part.added) text.insert(index, part.added);
    index += part.added.length;
  }
};

/**
 * Makes one person's edit of a text on the text there is by now. `before` is
 * what they started from and `after` what they left. What both typed stays.
 */
export const mergeText = (current: string, before: string, after: string) => {
  if (current === before || current === after) return after;
  if (before === after) return current;

  const start = new Y.Doc();
  start.getText().insert(0, before);
  const state = Y.encodeStateAsUpdate(start);
  // Fixed ids, so that the box and the database put the two in one order.
  const [theirs, mine] = [current, after].map((value, index) => {
    const doc = new Y.Doc();
    doc.clientID = index + 1;
    Y.applyUpdate(doc, state);
    write(doc.getText(), value);
    return doc;
  }) as [Y.Doc, Y.Doc];
  Y.applyUpdate(theirs, Y.encodeStateAsUpdate(mine));
  return theirs.getText().toString();
};

/** Where a place in a text is after the text around it has changed. */
export const movePosition = (before: string, after: string, place: number) => {
  let from = 0;
  let to = 0;
  for (const part of compare(before, after)) {
    const [old, now] = isSame(part)
      ? [part.same.length, part.same.length]
      : [part.removed.length, part.added.length];
    if (isSame(part) && from + old >= place)
      return to + Math.max(place - from, 0);
    // What is put in right at the place comes after it.
    if (from >= place) return to;
    from += old;
    to += now;
  }
  return to;
};
