/** Stands for one thing in a line that is not text, as in the document. */
const THING = '￼';
/** More work than this for one line is not worth it. */
const MOST_STEPS = 1_000_000;

const isThing = (node: Node) =>
  node instanceof HTMLElement &&
  (node.getAttribute('contenteditable') === 'false' ||
    (/^(BR|IMG)$/.test(node.nodeName) &&
      !/ProseMirror-(trailingBreak|separator)/.test(node.className)));

/** The text of a line as it is on the screen. */
export const readLine = (line: Node): string => {
  if (line.nodeType === Node.TEXT_NODE) return line.nodeValue ?? '';
  if (isThing(line)) return THING;
  return Array.from(line.childNodes).map(readLine).join('');
};

/** How much of that text is before a place in it. */
export const textOffset = (line: Node, node: Node, offset: number): number => {
  let before = 0;
  for (let at: Node = node, index = offset; ; ) {
    if (at.nodeType === Node.TEXT_NODE)
      before += Math.min(index, at.nodeValue?.length ?? 0);
    else
      for (const child of Array.from(at.childNodes).slice(0, index))
        before += readLine(child).length;
    if (at === line || !at.parentNode) return before;
    index = Array.from(at.parentNode.childNodes).indexOf(at as ChildNode);
    at = at.parentNode;
  }
};

/** The place on the screen after so much of that text. */
export const placeInText = (line: Node, offset: number) => {
  const walker = document.createTreeWalker(
    line,
    NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
    (node) =>
      node.nodeType === Node.TEXT_NODE || isThing(node)
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_SKIP
  );
  let left = offset;
  let first: Node | null = null;
  let last: Node | null = null;
  // Between two, the start of the second: tools put things after a word.
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (last && isThing(last) && last.contains(node)) continue;
    const length = readLine(node).length;
    if (node.nodeType === Node.TEXT_NODE && left < length)
      return { node, offset: left };
    first ??= node;
    last = node;
    left -= length;
  }
  if (!first || !last) return { node: line, offset: 0 };
  while (last !== first && !last.parentNode!.contains(first))
    last = last.parentNode!;
  if (last.nodeType === Node.TEXT_NODE)
    return { node: last, offset: last.nodeValue!.length };
  const parent: Node = last.parentNode!;
  return {
    node: parent,
    offset: Array.from(parent.childNodes).indexOf(last as ChildNode) + 1,
  };
};

/**
 * The place in `text` that is `offset` in `shown`, which is the same text
 * changed here and there. Inside or after a changed part it is the end of it.
 */
export const sameOffset = (shown: string, text: string, offset: number) => {
  if (shown === text) return offset;
  let start = 0;
  while (start < shown.length && shown[start] === text[start]) start++;
  if (offset <= start) return offset;
  let end = 0;
  while (
    end < Math.min(shown.length, text.length) - start &&
    shown[shown.length - 1 - end] === text[text.length - 1 - end]
  )
    end++;
  if (shown.length - offset <= end)
    return text.length - (shown.length - offset);

  // The longest run of letters that both have in the same order.
  const a = shown.slice(start, shown.length - end);
  const b = text.slice(start, text.length - end);
  if (a.length * b.length > MOST_STEPS) return text.length - end;
  const width = b.length + 1;
  const longest = new Uint16Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      longest[i * width + j] =
        a[i] === b[j]
          ? longest[(i + 1) * width + j + 1]! + 1
          : Math.max(
              longest[(i + 1) * width + j]!,
              longest[i * width + j + 1]!
            );
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const same = a[i] === b[j];
    if (start + i >= offset && same) return start + j;
    if (same) {
      i++;
      j++;
      if (start + i === offset) return start + j;
    } else if (longest[(i + 1) * width + j]! >= longest[i * width + j + 1]!)
      i++;
    else j++;
  }
  return text.length - end;
};

/** The one part of a text that was replaced, and what is there now. */
export const changeIn = (before: string, after: string) => {
  const least = Math.min(before.length, after.length);
  let from = 0;
  while (from < least && before[from] === after[from]) from++;
  let end = 0;
  while (
    end < least - from &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  )
    end++;
  return {
    from,
    to: before.length - end,
    text: after.slice(from, after.length - end),
  };
};
