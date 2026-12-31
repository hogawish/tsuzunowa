import { diffChars } from 'diff';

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

/** One place in a text where letters go, others come, or both. */
type Change = { from: number; to: number; added: string };

const findChanges = (before: string, after: string): Change[] => {
  const changes: Change[] = [];
  let from = 0;
  for (const part of compare(before, after)) {
    const { length } = isSame(part) ? part.same : part.removed;
    if (!isSame(part) && (length || part.added))
      changes.push({ from, to: from + length, added: part.added });
    from += length;
  }
  return changes;
};

/** Letters put in right beside a change are part of the same place. */
const isSamePlace = (one: Change, other: Change) =>
  one.from === one.to || other.from === other.to
    ? one.from <= other.to && other.from <= one.to
    : one.from < other.to && other.from < one.to;

/** Whether two texts made from the same one differ from it in one place. */
export const changeSamePlace = (before: string, one: string, other: string) => {
  const others = findChanges(before, other);
  return findChanges(before, one).some((change) =>
    others.some((beside) => isSamePlace(change, beside))
  );
};

/**
 * Makes one person's edit of a text on the text there is by now. `before` is
 * what they started from and `after` what they left. What the two did in
 * different places stays. Where they changed the same place, it would become a
 * text that neither of them wrote, so this edit is kept as it is, and not the
 * other one. Letters that both only took out are gone.
 */
export const mergeText = (current: string, before: string, after: string) => {
  if (current === before || current === after) return after;
  if (before === after) return current;

  const theirs = findChanges(before, current);
  // What both did alike is done once.
  const mine = findChanges(before, after).filter(
    (change) =>
      !theirs.some(
        ({ from, to, added }) =>
          from === change.from && to === change.to && added === change.added
      )
  );
  if (
    mine.some((change) =>
      theirs.some(
        (other) => (change.added || other.added) && isSamePlace(change, other)
      )
    )
  )
    return after;

  let merged = '';
  let place = 0;
  for (const { from, to, added } of [...theirs, ...mine].sort(
    (one, other) => one.from - other.from || one.to - other.to
  )) {
    merged += before.slice(place, from) + added;
    place = Math.max(place, to);
  }
  return merged + before.slice(place);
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
