import type { NotionRowProperty } from './notion-import-html';

type Row = {
  path: string;
  values?: string[];
  properties?: ReadonlyMap<string, NotionRowProperty | null>;
};

/**
 * What a rollup is held to. Notion writes one as plain text, whether it shows
 * the names of the related rows or something else of theirs, so a name can
 * only be known from the relation cells, which do say where each row is.
 */
export type RollupNames = {
  /** Names of rows that relations point at and this import does not hold. */
  hidden: ReadonlySet<string>;
  /** Names that the import shows anyway. */
  held: ReadonlySet<string>;
};

/** A name left out of a rollup, or a whole rollup that could not be checked. */
export type WithheldRollup = {
  target: string;
  reason: 'not-found' | 'not-checked';
};

const normal = (name: string) =>
  name.normalize('NFC').replace(/\s+/g, ' ').trim();

/** The rows a relation names, from its cell in the page and in the CSV. */
function* relatedRows(
  row: Row,
  readCell: (raw: string) => { name: string; href?: string }[]
) {
  for (const property of row.properties?.values() ?? [])
    for (const { target, link } of property?.relations ?? [])
      yield { name: target, href: link?.getAttribute('href') ?? undefined };
  for (const value of row.values ?? [])
    // Only a relation is followed by the file of what it names.
    if (value.includes('.html)'))
      yield* readCell(value).filter(({ href }) => href);
}

export function readRollupNames(
  rows: Iterable<Row & { name: string }>,
  readCell: (raw: string) => { name: string; href?: string }[],
  holds: (path: string, href: string) => boolean
): RollupNames {
  const hidden = new Set<string>();
  const held = new Set<string>();
  for (const row of rows) {
    held.add(normal(row.name));
    for (const { name, href } of relatedRows(row, readCell))
      if (name && !(href && holds(row.path, href))) hidden.add(normal(name));
  }
  return { hidden, held };
}

/** Whether a row names related rows at all, in a page or in the CSV. */
export const hasRelatedRows = (
  row: Row,
  readCell: (raw: string) => { name: string; href?: string }[]
) => !relatedRows(row, readCell).next().done;

const words =
  /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|am|pm|gmt|utc|jst|yes|no|true|false|(?:year|month|week|day|hour|minute|second)s?)\b/gi;

/** A count, a sum, a share, a date or a checkbox, which names no row. */
const isAggregate = (text: string) =>
  !/\p{L}/u.test(text.replace(words, '').replace(/[年月日時分秒午前後]/g, ''));

/**
 * The text of a rollup without the names of rows the import does not hold.
 * A rollup reads through a relation. In a row that shows none, nothing says
 * whose words these are, so they are left out as well.
 */
export function readRollup(
  text: string,
  { hidden, held }: RollupNames,
  related: boolean
): { text: string; withheld: WithheldRollup[] } {
  if (isAggregate(text)) return { text, withheld: [] };
  if (!related)
    return { text: '', withheld: [{ target: text, reason: 'not-checked' }] };
  const pieces = text.split(',');
  const kept: string[] = [];
  const withheld: WithheldRollup[] = [];
  for (let start = 0; start < pieces.length; ) {
    // A name can hold commas of its own, so the longest one counts.
    let end = pieces.length;
    let name = '';
    for (; end > start; end--) {
      name = normal(pieces.slice(start, end).join(','));
      if (held.has(name) || hidden.has(name)) break;
    }
    if (end > start && !held.has(name))
      withheld.push({ target: name, reason: 'not-found' });
    else kept.push(...pieces.slice(start, Math.max(end, start + 1)));
    start = Math.max(end, start + 1);
  }
  return withheld.length
    ? { text: kept.join(',').trim(), withheld }
    : { text, withheld };
}
