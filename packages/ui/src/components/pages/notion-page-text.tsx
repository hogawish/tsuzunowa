export function changedSpan(text: string | null, other: string | null) {
  let start = 0,
    end = 0;
  if (text && other && text !== other) {
    const limit = Math.min(text.length, other.length);
    while (start < limit && text[start] === other[start]) start++;
    while (
      end < limit - start &&
      text[text.length - 1 - end] === other[other.length - 1 - end]
    )
      end++;
    // Keep surrogate pairs together across the highlight boundaries.
    if (start && /[\uD800-\uDBFF]/.test(text[start - 1]!)) start--;
    if (end && /[\uDC00-\uDFFF]/.test(text[text.length - end]!)) end--;
  }
  return { start, end };
}
/** A linear highlight for the changed span. No HTML, embeds or remote media. */
export function NotionPageText({
  label,
  text,
  other,
}: {
  label: string;
  text: string | null;
  other: string | null;
}) {
  const { start, end } = changedSpan(text, other);
  return (
    <div className="min-w-0">
      <div className="mb-1 [overflow-wrap:anywhere] text-xs font-medium text-muted-foreground">
        {label}
      </div>
      <div
        dir="auto"
        className="whitespace-pre-wrap [overflow-wrap:anywhere] text-sm leading-relaxed"
      >
        {text === null ? (
          <span className="italic text-muted-foreground">Not available</span>
        ) : text === '' ? (
          <span className="italic text-muted-foreground">Empty</span>
        ) : text === other || !other ? (
          text
        ) : (
          <>
            {text.slice(0, start)}
            <mark className="rounded-sm bg-amber-100 text-inherit dark:bg-amber-900/60">
              {text.slice(start, text.length - end)}
            </mark>
            {text.slice(text.length - end)}
          </>
        )}
      </div>
    </div>
  );
}
