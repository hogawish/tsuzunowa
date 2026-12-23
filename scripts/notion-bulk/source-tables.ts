import { notionId } from '../../packages/ui/src/lib/notion-import-html';

/** One export's copy of a database's rows, the header first. */
export type TableVersion = {
  /** An `_all` CSV holds every row; any other holds what one view showed. */
  whole: boolean;
  modified?: number;
  weight: number;
  rows: string[][];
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

const linkId = (target: string) => {
  try {
    return notionId(
      decodeURIComponent(target.split(/[?#]/)[0]!).replace(
        /\.(?:html?|md|csv)$/i,
        ''
      )
    );
  } catch {
    return undefined;
  }
};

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

/**
 * Join the copies of one database's rows. The fullest copy is the base, so
 * that no row is lost; the others add what the base's export left out, and
 * replace a value only where they are later.
 */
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
      (b.modified ?? 0) - (a.modified ?? 0) ||
      b.weight - a.weight
  );
  const result: MergedTable = {
    rows: base!.rows.map((row) => [...row]),
    undecided: false,
    columns: [],
    changed: 0,
    added: 0,
    unplaced: 0,
  };
  // The latest copy is applied last, so that its values stay.
  others.sort((a, b) => (a.modified ?? 0) - (b.modified ?? 0));
  let latest = base!.modified;
  for (const other of others) {
    const [header, ...rows] = result.rows;
    const [otherHeader, ...otherRows] = other.rows;
    if (!otherHeader || !header) continue;
    const known = columnIndexes(header);
    const offered = columnIndexes(otherHeader);
    if (normalized(header[0]) !== normalized(otherHeader[0])) {
      result.undecided = true;
      continue;
    }
    const shared = [...offered].flatMap(([name, from]) => {
      const to = known.get(name);
      return to === undefined ? [] : [{ name, from, to }];
    });
    const agrees = (row: string[], candidate: string[]) =>
      shared.every(({ from, to }) => {
        const [a, b] = [row[from] ?? '', candidate[to] ?? ''];
        return (
          !a ||
          !b ||
          isFile(a) ||
          isFile(b) ||
          comparableCell(a) === comparableCell(b)
        );
      });

    const pairs = new Map<string[], string[]>();
    const taken = new Set<string[]>();
    const pair = (row: string[], candidate: string[]) => {
      pairs.set(row, candidate);
      taken.add(candidate);
    };
    const settle = (left: string[][], right: string[][]) => {
      if (left.length === 1 && right.length === 1)
        return pair(left[0]!, right[0]!);
      for (const row of left) {
        const fits = right.filter((candidate) => agrees(row, candidate));
        if (
          fits.length === 1 &&
          left.filter((each) => agrees(each, fits[0]!)).length === 1
        )
          pair(row, fits[0]!);
      }
      const [row, ...more] = left.filter((each) => !pairs.has(each));
      const [candidate, ...rest] = right.filter((each) => !taken.has(each));
      if (row && candidate && !more.length && !rest.length)
        pair(row, candidate);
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
      if (right?.length === 1 && left.length === 1 && !pairs.has(left[0]!))
        pair(left[0]!, right[0]!);
    }

    const later =
      latest !== undefined &&
      other.modified !== undefined &&
      other.modified !== latest
        ? other.modified > latest
        : undefined;
    for (const [row, target] of pairs)
      for (const { from, to } of shared) {
        const [value, current] = [row[from] ?? '', target[to] ?? ''];
        // An export may leave a whole column blank, so a blank is no answer.
        if (!value || !current || isFile(value) || isFile(current)) continue;
        const differs = comparableCell(value) !== comparableCell(current);
        if (differs && later === undefined) result.undecided = true;
        if (!later) continue;
        target[to] = value;
        if (differs) result.changed++;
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
      for (const [row, target] of pairs) target[to] = row[from] ?? '';
    }

    const unpaired = otherRows.filter((row) => !pairs.has(row));
    for (const [title, left] of group(unpaired, (row) =>
      comparableCell(row[0])
    )) {
      const free = (byTitle.get(title) ?? []).filter((row) => !taken.has(row));
      // Rows alike enough to be one already there are not entered twice.
      const missing = [
        ...left.filter((row) => !free.some((each) => agrees(row, each))),
        ...left.filter((row) => free.some((each) => agrees(row, each))),
      ].slice(0, Math.max(0, left.length - free.length));
      result.unplaced += left.length - missing.length;
      for (const row of missing) {
        const entry = header.map(() => '');
        for (const { from, to } of [...shared, ...extra])
          entry[to] = row[from] ?? '';
        result.rows.push(entry);
        result.added++;
      }
    }
    if (later) latest = other.modified;
  }
  return result;
}
