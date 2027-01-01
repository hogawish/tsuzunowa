import { deviceWorkspace } from '@colanode/ui/lib/workspace-names';

import { formatMegabytes, type TransferManifest } from './format';
import type { ImportNote, ImportNoteCode } from './plan';

// Each says what was left out and what stands in its place.
const messages: Record<ImportNoteCode, string> = {
  'unfinished-upload': 'Uploads that never finished are left out.',
  'file-unavailable':
    'Attachments that could not be read are left out. A line with the name stands in their place.',
  'file-missing':
    'Attachments that are not in the file are replaced by a line with the name.',
  'icon-unavailable':
    'Uploaded icons that could not be carried over are replaced by the default icon. A container goes without one.',
  'value-without-column':
    'Values of columns that no longer exist are left out.',
  'unsupported-value':
    'Values that do not fit the type of their column are left out.',
  'inline-view-unused':
    'Views that belong to a block on a page outside the file are left out.',
  'link-outside':
    'Links to pages that are not in the file lead to the original workspace.',
  'link-unsafe': 'Links of an unsafe kind are removed. Their text is kept.',
  'page-outside':
    'Pages shown in a body that are not in the file become links to the original workspace.',
  'database-outside':
    'Embedded databases that are not in the file are replaced by a line with the name.',
  'view-missing':
    'Embedded databases whose view is not in the file show their first view.',
  'mention-as-text': 'Mentions become text.',
  'formatting-left-out':
    'Formatting the editor does not allow together, such as bold inside code, is left out. The text is kept.',
  'body-adjusted':
    'Blocks that break the rules of the editor are completed with an empty line, or kept as plain paragraphs.',
  'source-part-missing':
    'Parts of the notebook that are missing or could not be read are left out.',
  'source-order-unknown':
    'Some sections are in the order of their file names, as their order in OneNote could not be read.',
  'source-deleted-omitted':
    'Sections that were deleted in OneNote are left out.',
  'source-layout-flattened':
    'List markers, note tags, indentation or table layout are left out. The text is kept.',
  'source-content-omitted':
    'Some source content, such as handwriting or equations, is left out.',
  'source-link-unresolved':
    'Links with an unavailable target or unsupported address are left out. Their text is kept.',
  'person-not-linked':
    'People who are not in this workspace are kept by name in a text column.',
  'record-not-linked':
    'Related rows that are not in the file are kept by name in a text column.',
  'relation-without-database':
    'Relation columns to a database that is not in the file have no database to choose from.',
  'column-not-here':
    'Values are left out when the database has no column with the same name and type.',
  'column-ambiguous':
    'Values are left out when more than one column has the name, unless one was chosen.',
  'option-ambiguous':
    'Options are left out when more than one option of the column has the name.',
  'option-not-here':
    'Options the database does not have are left out of the rows.',
  'person-left-out':
    'People who are not in this workspace are left out of the rows.',
  'record-left-out': 'Related rows that are not here are left out of the rows.',
  'filter-changed':
    'View filters lose people, rows or options that are not here, so these views can show more rows.',
};

/** What differs when the source is a library, whose pages have no address. */
export const libraryMessages: Partial<Record<ImportNoteCode, string>> = {
  'link-outside': `Links to pages that stay in the ${deviceWorkspace.inText} become text.`,
  'page-outside': `Pages shown in a body that stay in the ${deviceWorkspace.inText} become a line with the name.`,
  'database-outside': `Embedded databases that stay in the ${deviceWorkspace.inText} become a line with the name.`,
  'record-not-linked': `Related rows that stay in the ${deviceWorkspace.inText} are kept by name in a text column.`,
  'relation-without-database': `Relation columns to a database that stays in the ${deviceWorkspace.inText} have no database to choose from.`,
};

export type NoteSummary = {
  code: ImportNoteCode;
  message: string;
  count: number;
  /** Where it happens, for a person who wants to look. */
  places: string[];
};

export const summarizeNotes = (
  notes: readonly ImportNote[],
  instead: Partial<Record<ImportNoteCode, string>> = {}
): NoteSummary[] => {
  const groups = new Map<ImportNoteCode, NoteSummary>();
  for (const note of notes) {
    const group = groups.get(note.code) ?? {
      code: note.code,
      message: instead[note.code] ?? messages[note.code],
      count: 0,
      places: [],
    };
    group.count += note.count ?? 1;
    const place = [note.item || 'Untitled', note.detail]
      .filter(Boolean)
      .join(' · ');
    if (!group.places.includes(place)) group.places.push(place);
    groups.set(note.code, group);
  }
  return [...groups.values()];
};

/** How many rows have a value the database has no column for, by column. */
export const countMissingColumns = (notes: readonly ImportNote[]) => {
  const counts = new Map<string, number>();
  for (const { code, detail } of notes)
    if (code === 'column-not-here' && detail)
      counts.set(detail, (counts.get(detail) ?? 0) + 1);
  return [...counts].map(([name, rows]) => ({ name, rows }));
};

export const countTransfer = (manifest: TransferManifest) => {
  const count = (kind: string) =>
    manifest.nodes.filter((node) => node.kind === kind).length;
  return {
    pages: count('page') + count('folder'),
    databases: count('database'),
    rows: count('record'),
    files: manifest.files.length,
    fileBytes: manifest.files.reduce((sum, file) => sum + file.size, 0),
  };
};

export const describeCounts = (counts: {
  pages: number;
  databases: number;
  rows: number;
  files: number;
}) =>
  (
    [
      [counts.pages, 'page', 'pages'],
      [counts.databases, 'database', 'databases'],
      [counts.rows, 'row', 'rows'],
      [counts.files, 'attachment', 'attachments'],
    ] as const
  )
    .map(
      ([count, one, many]) =>
        `${count.toLocaleString('en')} ${count === 1 ? one : many}`
    )
    .join(' · ');

/** How much a whole workspace holds. Spaces are counted with the pages. */
export const describeContents = ({
  items,
  files,
  bytes,
}: {
  items: number;
  files: number;
  bytes: number;
}) =>
  `${items.toLocaleString('en')} pages and rows, ${files.toLocaleString('en')} ${files === 1 ? 'attachment' : 'attachments'}${bytes > 0 ? ` (${formatMegabytes(bytes)})` : ''}`;
