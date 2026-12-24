import { resolveNotionRowId } from './source-row-id';

/** One export's copy of a database's rows, the header first. */
export type TableVersion = {
  /** An `_all` CSV holds every row; any other holds what one view showed. */
  whole: boolean;
  modified?: number;
  weight: number;
  rows: string[][];
  /** Real archive references checked by the source adapter, one per data row. */
  rowIds?: (string | undefined)[];
};

export type MergedTable = {
  rows: string[][];
  /** Two copies disagree and nothing says which one is later. */
  undecided: boolean;
  /** Columns only a lesser copy had, or had values for. */
  columns: string[];
  /** Cells where the later value replaced another one. */
  changed: number;
  /** Rows only a lesser copy had. They are kept, at the end. */
  added: number;
  /** Rows of a lesser copy that fit no single row. What only they hold is
   * not in the result. */
  unplaced: number;
};

const normalized = (value?: string) =>
  (value ?? '').trim().normalize('NFC').replace(/\r\n?/g, '\n');

const linkId = (target: string) => resolveNotionRowId('Link (' + target + ')');

/** Exports name a linked page differently: by title and web address, or as
 * "Untitled" and a file. Only the page's ID is the same in both. */
export const comparableCell = (value?: string) =>
  normalized(value).replace(
    /[^,()\n]*\(([^()\n]*)\)/g,
    (text, target: string) => {
      const id = linkId(target);
      return id ? 'notion:' + id : text;
    }
  );

/** A path into its own export, which means nothing beside another table. */
const isFile = (value: string) =>
  /(?:^|[\s,(])(?![a-z][a-z\d+.-]*:)[^\s,()]*%?[^\s,()]*\/[^\s,()/]+\.(?!html?\b|md\b|csv\b)[a-z\d]{1,8}(?=$|[\s,)])/i.test(
    value
  );

function columnIndexes(header: readonly string[]) {
  const indexes = new Map<string, number>();
  const repeated = new Set<string>();
  header.forEach((name, index) => {
    const key = normalized(name);
    if (!key || indexes.has(key)) repeated.add(key);
    else indexes.set(key, index);
  });
  repeated.forEach((key) => indexes.delete(key));
  return indexes;
}

function group<T>(rows: readonly T[], key: (row: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows)
    groups.set(key(row), [...(groups.get(key(row)) ?? []), row]);
  return groups;
}

/** Join only explicitly identified rows; ZIP timestamps are not content revisions. */
export function mergeTables(
  versions: readonly TableVersion[],
  /** Titles in `from` whose page has another title in `to`. */
  renamed: (
    from: TableVersion,
    to: TableVersion
  ) => ReadonlyMap<string, string> = () => new Map()
): MergedTable {
  const [base, ...others] = [...versions].sort(
    (a, b) =>
      Number(b.whole) - Number(a.whole) ||
      b.rows.length - a.rows.length ||
      (JSON.stringify(a.rows) < JSON.stringify(b.rows)
        ? -1
        : JSON.stringify(a.rows) > JSON.stringify(b.rows)
          ? 1
          : 0)
  );
  const result: MergedTable = {
    rows: base!.rows.map((row) => [...row]),
    undecided: false,
    columns: [],
    changed: 0,
    added: 0,
    unplaced: 0,
  };
  const verifiedRows = new WeakMap<string[], string>();
  for (const [index, id] of (base!.rowIds ?? []).entries())
    if (id) verifiedRows.set(result.rows[index + 1]!, id);
  // The latest copy is applied last, so that its values stay.
  for (const other of others) {
    for (const [index, id] of (other.rowIds ?? []).entries())
      if (id) verifiedRows.set(other.rows[index + 1]!, id);
    const [header, ...rows] = result.rows;
    const [otherHeader, ...otherRows] = other.rows;
    if (!otherHeader || !header) continue;
    const known = columnIndexes(header);
    const offered = columnIndexes(otherHeader);
    if (known.size !== header.length || offered.size !== otherHeader.length) {
      result.undecided = true;
      continue;
    }
    if (JSON.stringify(other.rows) === JSON.stringify(result.rows)) continue;
    if (normalized(header[0]) !== normalized(otherHeader[0])) {
      result.undecided = true;
      continue;
    }
    const shared = [...offered].flatMap(([name, from]) => {
      const to = known.get(name);
      return to === undefined ? [] : [{ name, from, to }];
    });
    const pairs = new Map<string[], string[]>();
    const taken = new Set<string[]>();
    const pair = (row: string[], candidate: string[]) => {
      pairs.set(row, candidate);
      taken.add(candidate);
    };
    const identity = (row: string[], heading: string[]) => {
      const indexes = [
        0,
        ...heading.flatMap((name, index) =>
          normalized(name) === 'Body page' ? [index] : []
        ),
      ];
      const ids = indexes.flatMap((index) => {
        const target = row[index]?.match(/\(([^()\n]+)\)\s*$/)?.[1];
        const id = target && linkId(target);
        return id ? [id] : [];
      });
      const verified = verifiedRows.get(row);
      if (verified) ids.push(verified);
      return new Set(ids).size === 1 ? ids[0] : undefined;
    };
    const settle = (left: string[][], right: string[][]) => {
      for (const row of left) {
        const id = identity(row, otherHeader);
        if (!id) continue;
        const fits = right.filter(
          (candidate) => identity(candidate, header) === id
        );
        if (
          fits.length === 1 &&
          left.filter((each) => identity(each, otherHeader) === id).length === 1
        )
          pair(row, fits[0]!);
      }
    };
    const byTitle = group(rows, (row) => comparableCell(row[0]));
    const titles = group(otherRows, (row) => comparableCell(row[0]));
    for (const [title, left] of titles) settle(left, byTitle.get(title) ?? []);
    const newTitles = renamed(other, base!);
    for (const [title, left] of titles) {
      const before = newTitles.get(title);
      const right = before
        ? byTitle.get(comparableCell(before))?.filter((row) => !taken.has(row))
        : undefined;
      if (
        right?.length === 1 &&
        left.length === 1 &&
        !pairs.has(left[0]!) &&
        identity(left[0]!, otherHeader) &&
        identity(left[0]!, otherHeader) === identity(right[0]!, header)
      )
        pair(left[0]!, right[0]!);
    }

    for (const [row, target] of pairs)
      for (const { from, to } of shared) {
        const [value, current] = [row[from] ?? '', target[to] ?? ''];
        // An export may leave a whole column blank, so a blank is no answer.
        if (!value || value === current) continue;
        if (current || isFile(value) || /https?:|[\\/]/i.test(value))
          result.undecided = true;
        else {
          target[to] = value;
          result.columns.push(header[to]!);
        }
      }

    const blank = (to: number) => rows.every((row) => !row[to]);
    const extra = [...offered].flatMap(([name, from]) => {
      const to = known.get(name);
      if (to !== undefined && !blank(to)) return [];
      if (
        header.some((each, index) => index !== to && normalized(each) === name)
      )
        return [];
      if (!otherRows.some((row) => row[from]) && to !== undefined) return [];
      return [{ from, to: to ?? header.push(otherHeader[from]!) - 1 }];
    });
    for (const row of rows) while (row.length < header.length) row.push('');
    for (const { from, to } of extra) {
      result.columns.push(header[to]!);
      for (const [row, target] of pairs) {
        const value = row[from] ?? '';
        if (isFile(value) || /https?:|[\\/]/i.test(value))
          result.undecided = true;
        else target[to] = value;
      }
    }

    const unpaired = otherRows.filter((row) => !pairs.has(row));
    if (unpaired.length) {
      result.undecided = true;
      result.unplaced += unpaired.length;
      continue;
    }
  }
  return result;
}
