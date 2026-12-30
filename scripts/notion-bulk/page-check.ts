import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import {
  parseNotionSourceUrl,
  richTextContentSchema,
  type Block,
  type FieldAttributes,
  type FieldValue,
  type NodeAttributes,
  type PageExportSnapshot,
  type RichTextContent,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';

import {
  attributes,
  bodyMutations,
  meta,
  type PlannedNode,
} from './checkpoint';
import { archiveDatabaseId } from './notion-rows';
import type { PlanSummary } from './plan';
import type { Target } from './transfer';
import { notionId, stem } from '../../packages/ui/src/lib/notion-import-html';

export type CheckedKind = 'page' | 'database' | 'record';

/** One node as one source has it, with every ID replaced by a name. */
export type Side = {
  id: string;
  path: string;
  kind: CheckedKind;
  title: string;
  /** From the outermost, without the node itself. */
  place: string[];
  values: Map<string, string>;
  lines: string[];
  files: string[];
};

export type Difference = {
  what: 'kind' | 'title' | 'place' | 'values' | 'body' | 'files';
  before: string[];
  after: string[];
};

export type LiveState =
  | { status: 'not-read' }
  /** Deleted, or not shown to the account that asked. */
  | { status: 'unavailable' }
  | {
      status: 'read';
      title: string;
      lines: string[];
      /** Blocks in the body, counting those that show nothing. */
      blocks: number;
      /** What differs from the import, so somebody changed it since. */
      changes: Difference[];
      /** The body was saved again with the same words in it. */
      resaved: boolean;
      /** It is no longer inside what the import put it in. */
      moved: boolean;
    };

export type LiveReader = {
  snapshot(id: string, offset?: number): Promise<PageExportSnapshot>;
};

const checked = new Set(['page', 'database', 'record']);

/**
 * Read a checkpoint without leaving anything beside it. SQLite writes its own
 * files next to a WAL database that is opened the ordinary way.
 */
export async function withPlan<T>(
  directory: string,
  read: (plan: Plan) => T | Promise<T>
): Promise<T> {
  const path = join(directory, 'migration.sqlite');
  if (!existsSync(path)) throw new Error('No migration.sqlite in ' + directory);
  const log = path + '-wal';
  const busy = () => existsSync(log) && statSync(log).size > 0;
  const before = statSync(path);
  const atRest = !busy();
  const url = pathToFileURL(path);
  if (atRest) url.search = '?mode=ro&immutable=1';
  const db = new DatabaseSync(url, { readOnly: true });
  let result: T;
  try {
    db.exec('BEGIN');
    result = await read(new Plan(db));
  } finally {
    db.close();
  }
  const after = statSync(path);
  if (
    atRest &&
    (busy() || after.mtimeMs !== before.mtimeMs || after.size !== before.size)
  )
    throw new Error('The plan changed while it was being read. Run it again.');
  return result;
}

export class Plan {
  readonly summary: PlanSummary;
  readonly target: Target | undefined;
  readonly sha256: string | undefined;

  constructor(readonly db: DatabaseSync) {
    const summary = meta<PlanSummary>(db, 'summary');
    if (!summary || meta(db, 'pendingHarvestPlan'))
      throw new Error('Finish the plan before checking a page.');
    this.summary = summary;
    const binding = meta<{ sha256?: string; selection?: { target?: Target } }>(
      db,
      'binding'
    );
    this.sha256 = binding?.sha256;
    this.target = meta<Target>(db, 'destination') ?? binding?.selection?.target;
  }

  byId(id: string) {
    return this.db.prepare('SELECT * FROM nodes WHERE id=?').get(id) as
      | PlannedNode
      | undefined;
  }

  byPath(path: string) {
    return this.db.prepare('SELECT * FROM nodes WHERE path=?').get(path) as
      | PlannedNode
      | undefined;
  }

  children(id: string) {
    return this.db
      .prepare('SELECT * FROM nodes WHERE parent_id=? ORDER BY rowid')
      .all(id) as unknown as PlannedNode[];
  }

  /** Everything imported from one Notion page or database. */
  byNotionId(id: string) {
    const found = this.db
      .prepare(
        `SELECT * FROM nodes WHERE source_id=?1
           OR json_extract(attrs, '$.metadata."notion.id"')=?1
           OR replace(lower(path), '-', '') LIKE '%' || ?1 || '%'`
      )
      .all(id) as unknown as PlannedNode[];
    // A path also names the pages around it, so the ID has to be its own.
    return found.filter(
      (row) => checked.has(attributes(row).type) && this.notionId(row) === id
    );
  }

  notionId(row: PlannedNode): string | undefined {
    const attrs = attributes(row) as { metadata?: Record<string, string> };
    const known =
      attrs.metadata?.['notion.id'] ??
      row.source_id ??
      (/\.(html?|md|csv)$/i.test(row.path)
        ? (archiveDatabaseId(row.path) ?? notionId(stem(row.path)))
        : undefined);
    return known?.replaceAll('-', '').toLowerCase();
  }

  name(id: string) {
    const row = this.byId(id);
    return row && nameOf(attributes(row));
  }

  body(id: string): RichTextContent | undefined {
    let doc: YDoc | undefined;
    for (const update of bodyMutations(this.db, id)) {
      doc ??= new YDoc();
      doc.applyUpdate(update.data.data);
    }
    const parsed = richTextContentSchema.safeParse(doc?.getObject());
    return parsed.success ? parsed.data : undefined;
  }

  fields(row: PlannedNode): Record<string, FieldAttributes> {
    const parent = this.byId(row.parent_id);
    const attrs = parent && attributes(parent);
    return attrs?.type === 'database' ? attrs.fields : {};
  }

  files(id: string) {
    return this.db
      .prepare('SELECT id, path FROM files WHERE owner=? ORDER BY path')
      .all(id)
      .map((file) => this.fileName(String(file.id)) ?? String(file.path));
  }

  fileName(id: string) {
    const name = this.name(id);
    if (name) return name;
    const file = this.db.prepare('SELECT path FROM files WHERE id=?').get(id);
    return file && String(file.path).split('/').at(-1);
  }

  side(row: PlannedNode): Side {
    const attrs = attributes(row);
    const place: string[] = [];
    const seen = new Set<string>([row.id]);
    for (
      let parent = this.byId(row.parent_id);
      parent && !seen.has(parent.id);
      parent = this.byId(parent.parent_id)
    ) {
      seen.add(parent.id);
      place.unshift(nameOf(attributes(parent)));
    }
    return {
      id: row.id,
      path: row.path,
      kind: attrs.type as CheckedKind,
      title: nameOf(attrs),
      place,
      values:
        attrs.type === 'record'
          ? readValues(attrs.fields, this.fields(row), (id) => this.name(id))
          : new Map(),
      lines: bodyLines(row.id, this.body(row.id), (id) => this.fileName(id)),
      files: this.files(row.id),
    };
  }
}

export const nameOf = (attrs: NodeAttributes) =>
  'name' in attrs && typeof attrs.name === 'string' ? attrs.name : '';

/** What a row shows in each column, by the name of the column. */
export function readValues(
  values: Record<string, FieldValue> | undefined,
  fields: Record<string, FieldAttributes>,
  name: (id: string) => string | undefined
) {
  const shown = new Map<string, string>();
  for (const [id, value] of Object.entries(values ?? {})) {
    const field = fields[id];
    // A column removed since keeps its values in the row, out of sight.
    if (!field) continue;
    const options =
      'options' in field
        ? (field.options as Record<string, { name: string }> | null | undefined)
        : undefined;
    const say = (item: unknown) =>
      options?.[String(item)]?.name ??
      (field.type === 'relation' ? name(String(item)) : undefined) ??
      String(item);
    const text = Array.isArray(value.value)
      ? value.value.map(say).join(', ')
      : say(value.value);
    if (text) shown.set(field.name, text);
  }
  return shown;
}

// A file and a page are shown by a block with their own ID.
const shownBy = ({ id, attrs }: Block) =>
  String(attrs?.id ?? attrs?.sourceDatabaseId ?? id);

const words = (block: Block) =>
  (block.content ?? [])
    .map((leaf) => leaf.text ?? (leaf.type === 'hardBreak' ? '\n' : ''))
    .join('');

/**
 * The words and embedded items of a body in reading order. Two plans give the
 * same block different IDs, so a block that shows another node is told by its
 * name. Empty paragraphs are left out: the editor adds and removes them.
 */
export function bodyLines(
  owner: string,
  body: RichTextContent | null | undefined,
  name: (id: string) => string | undefined
) {
  const children = new Map<string, Block[]>();
  for (const block of Object.values(body?.blocks ?? {})) {
    const siblings = children.get(block.parentId);
    if (siblings) siblings.push(block);
    else children.set(block.parentId, [block]);
  }
  const lines: string[] = [];
  const seen = new Set<string>();
  const read = (parent: string) => {
    const blocks = children.get(parent) ?? [];
    blocks.sort((a, b) => (a.index < b.index ? -1 : a.index > b.index ? 1 : 0));
    for (const block of blocks) {
      if (seen.has(block.id)) continue;
      seen.add(block.id);
      const text = words(block).trim();
      const shown = embedded.has(block.type)
        ? (name(shownBy(block)) ?? '')
        : undefined;
      if (shown !== undefined) lines.push('[' + block.type + '] ' + shown);
      else if (text) lines.push(text);
      read(block.id);
    }
  };
  read(owner);
  return lines;
}

/** Blocks that show another node. They cannot be copied to another page. */
export const embedded = new Set([
  'file',
  'page',
  'folder',
  'database',
  'tempFile',
]);

export const showsAnother = (line: string) =>
  /^\[(?:file|page|folder|database|tempFile)\] /.test(line);

export const without = (from: string[], other: string[]) => {
  const left = new Map<string, number>();
  for (const line of other) left.set(line, (left.get(line) ?? 0) + 1);
  return from.filter((line) => {
    const count = left.get(line) ?? 0;
    if (count) left.set(line, count - 1);
    return !count;
  });
};

type Shown = Pick<Side, 'title' | 'values' | 'lines' | 'files'> &
  Partial<Pick<Side, 'kind' | 'place'>>;

/** What a person would see differ. Nothing decides which side is right. */
export function compareSides(before: Shown, after: Shown): Difference[] {
  const found: Difference[] = [];
  const add = (what: Difference['what'], a: string[], b: string[]) => {
    if (!isDeepStrictEqual(a, b)) found.push({ what, before: a, after: b });
  };
  if (before.kind && after.kind) add('kind', [before.kind], [after.kind]);
  add('title', [before.title], [after.title]);
  if (before.place && after.place)
    add('place', [before.place.join(' / ')], [after.place.join(' / ')]);
  const values = ({ values }: Shown) =>
    [...values].map(([name, value]) => name + ': ' + value).sort();
  add(
    'values',
    without(values(before), values(after)),
    without(values(after), values(before))
  );
  if (!isDeepStrictEqual(before.lines, after.lines))
    // Both empty means that the same lines are in another order.
    found.push({
      what: 'body',
      before: without(before.lines, after.lines),
      after: without(after.lines, before.lines),
    });
  add(
    'files',
    without(before.files, after.files),
    without(after.files, before.files)
  );
  return found;
}

/** What the import made against what Tsuzunowa holds now. Only reads. */
export async function readLive(
  client: LiveReader,
  plan: Plan,
  row: PlannedNode
): Promise<LiveState> {
  let now: PageExportSnapshot;
  try {
    now = await client.snapshot(row.id);
  } catch (error) {
    if ([403, 404].includes((error as { status?: number }).status ?? 0))
      return { status: 'unavailable' };
    throw error;
  }
  const made = plan.side(row);
  const attached = new Map(
    [...now.files, ...now.children].map(({ id, name }) => [id, name])
  );
  const name = (id: string) => attached.get(id) ?? plan.fileName(id);
  const lines = bodyLines(row.id, now.content, name);
  const changes = compareSides(
    { title: made.title, values: made.values, lines: made.lines, files: [] },
    {
      title: now.name ?? '',
      values: readValues(
        now.values,
        { ...plan.fields(row), ...now.fields },
        name
      ),
      lines,
      files: [],
    }
  );
  return {
    status: 'read',
    title: now.name ?? '',
    lines,
    blocks: Object.keys(now.content?.blocks ?? {}).length,
    changes,
    resaved:
      !changes.some(({ what }) => what === 'body') &&
      !isDeepStrictEqual(
        now.content?.blocks ?? {},
        plan.body(row.id)?.blocks ?? {}
      ),
    moved: !(await isInside(client, row.parent_id, row.id)),
  };
}

async function isInside(client: LiveReader, parent: string, id: string) {
  let offset: number | null = 0;
  while (offset !== null) {
    let page: PageExportSnapshot;
    try {
      page = await client.snapshot(parent, offset);
    } catch (error) {
      if ([403, 404].includes((error as { status?: number }).status ?? 0))
        return false;
      throw error;
    }
    if (page.children.some((child) => child.id === id)) return true;
    offset = page.nextOffset;
  }
  return false;
}

export type Found =
  | { status: 'found'; row: PlannedNode }
  | { status: 'several'; rows: PlannedNode[] };

/** The imported node behind a Tsuzunowa address, its ID or a Notion address. */
export function findPage(plan: Plan, address: string): Found {
  const source = parseNotionSourceUrl(address);
  if (source) {
    const rows = plan.byNotionId(source.id);
    if (rows.length > 1) return { status: 'several', rows };
    if (rows[0]) return { status: 'found', row: rows[0] };
    throw new Error(
      'This import made nothing from that Notion page. A row that came from a table without its page has no Notion ID: use its Tsuzunowa address.'
    );
  }
  const parts = address
    .trim()
    .split(/[?#]/)[0]!
    .split('/')
    .filter((part) => /^[a-z0-9]{28}$/.test(part));
  const workspace = parts.find((part) => part.endsWith('wc'));
  if (workspace && plan.target && workspace !== plan.target.workspaceId)
    throw new Error('That address is in another workspace than this import.');
  const id = parts.at(-1);
  if (!id || id === workspace)
    throw new Error('Give the address of a page in Tsuzunowa or in Notion.');
  const row = plan.byId(id);
  if (!row)
    throw new Error(
      'This import did not make that page. It may have been made or copied in Tsuzunowa later.'
    );
  if (!checked.has(attributes(row).type))
    throw new Error('Give the address of a page, a database or a row.');
  return { status: 'found', row };
}
