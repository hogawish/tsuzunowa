// Added in the Tsuzunowa fork.
/**
 * How wide the columns of a layout are. Every column keeps its own width as a
 * share of the row, where 1 is the share it has when all of them are equal. A
 * column that is moved or removed therefore needs no change to the others.
 */

const readColumnWidth = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.min(Math.max(value, 0.001), 1_000_000)
    : null;

/**
 * The widths to show for stored, measured or imported ones, 1 on average, or
 * null when the columns are equally wide. A column without a usable width gets
 * the average of the others, so that any stored values fill the row exactly.
 */
export const resolveColumnWidths = (
  values: readonly unknown[]
): number[] | null => {
  const widths = values.map(readColumnWidth);
  const known = widths.filter((width) => width !== null);
  if (known.length === 0) return null;
  const average = known.reduce((sum, width) => sum + width, 0) / known.length;
  const shares = widths.map((width) =>
    Math.max(Math.round(((width ?? average) / average) * 10_000) / 10_000, 0.01)
  );
  return shares.every((share) => share === 1) ? null : shares;
};
