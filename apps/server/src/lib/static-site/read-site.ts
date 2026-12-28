import { createHash } from 'node:crypto';

import {
  FileStatus,
  richTextContentSchema,
  type FieldAttributes,
  type Node,
  type RecordNode,
  type RichTextContent,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { canReadChatNode } from '@colanode/server/lib/chat-policy';
import { fetchNodeTree, mapNode } from '@colanode/server/lib/nodes';
import { isSharedFileBlock } from '@colanode/server/lib/page-shares';
import type { SiteReader } from '@colanode/server/lib/static-site/access';
import {
  createRollupReader,
  type SiteRecord,
} from '@colanode/server/lib/static-site/rollups';
import {
  selectViews,
  type SelectedDatabase,
  type SiteView,
} from '@colanode/server/lib/static-site/select-views';
import { createTurns, inTurns } from '@colanode/server/lib/static-site/turns';
import {
  storedFileColumns,
  type StoredFile,
} from '@colanode/server/lib/storage/stored-files';

export type SiteOptions = {
  /** Adds a table with every row and column to each database. */
  everything: boolean;
  /** The largest attachment to take, in bytes. Null takes all, 0 none. */
  maxFileSize: number | null;
};

export type SiteEntry = {
  id: string;
  kind: 'page' | 'folder' | 'database' | 'record';
  name: string;
  /** Where its page is in the export. */
  path: string;
  /** The entry it is under, which its page leads back to. */
  parentId: string | null;
  children: Set<string>;
  files: Set<string>;
  /** Images a gallery may show for a row. */
  covers: { 'first-image'?: string; 'page-cover'?: string };
  /**
   * Whether what is under it is exported too. It is not for a database that is
   * only here because a page shows it, nor for the rows of one.
   */
  followed: boolean;
  tree: Node[];
};

export type SiteDatabase = {
  fields: Record<string, FieldAttributes>;
  nameField: string;
  views: SiteView[];
  /** Every row this person may read. Only `selected` says which are shown. */
  records: Map<string, SiteRecord>;
  /** How the rollups are calculated, by field. */
  rollupNotes: ReadonlyMap<string, string>;
  recordNodes: Map<string, Node>;
  embeddedViewIds: Set<string>;
  selected: SelectedDatabase;
  /** The rows a gallery shows with the cover chosen for their page. */
  pageCovers: Set<string>;
};

export type SiteFile = {
  id: string;
  node: Node;
  parentId: string;
  name: string;
  mimeType: string;
  subtype: string;
  size: number;
  path: string;
  stored: StoredFile | null;
  /** Changes with its content, and is known without reading it. */
  source: string;
  /** Why it is not in the export. */
  problem?: string;
  /** Left out because the person chose so, which is not a failure. */
  omitted?: boolean;
};

export type Site = {
  rootId: string;
  workspaceId: string;
  entries: Map<string, SiteEntry>;
  databases: Map<string, SiteDatabase>;
  files: Map<string, SiteFile>;
  people: Map<string, string>;
  /** Those whose name is written on a page. */
  namedPeople: Set<string>;
  /** Whether the names of people were left out. */
  peopleHidden: boolean;
  /** Databases that a page shows, and that may not be read. */
  unreadableDatabases: number;
  /** The databases that rollups were worked out from, with what is above. */
  rollupTrees: ReadonlyMap<string, Node[]>;
  /** The fields of a row that was exported by itself, without its database. */
  rootRecord: {
    fields: FieldAttributes[];
    record: SiteRecord;
    nameField: string;
    rollupNotes: ReadonlyMap<string, string>;
  } | null;
};

export class SiteUnavailableError extends Error {}

const BATCH = 100;
const RECORD_BATCH = 1000;
const LOOKUP_BATCH = 500;

const toRecord = (node: Node): SiteRecord | null =>
  node.type === 'record'
    ? {
        id: node.id,
        name: node.name,
        createdAt: node.createdAt,
        createdBy: node.createdBy,
        updatedAt: node.updatedAt,
        updatedBy: node.updatedBy,
        fields: node.fields,
      }
    : null;

const parseBody = (content: unknown): RichTextContent | null => {
  const parsed = richTextContentSchema.safeParse(content);
  return parsed.success ? parsed.data : null;
};

/** The bodies of these pages and rows, for as many as have one. */
export const readBodies = async (
  workspaceId: string,
  ids: string[]
): Promise<Map<string, RichTextContent | null>> => {
  if (!ids.length) return new Map();
  const rows = await database
    .selectFrom('documents')
    .select(['id', 'content'])
    .where('workspace_id', '=', workspaceId)
    .where('id', 'in', ids)
    .execute();
  return new Map(rows.map((row) => [row.id, parseBody(row.content)]));
};

const forbiddenInNames = /[<>:"/\\|?*\p{Cc}]/gu;

/**
 * A short name for something in the export of a page. It stays the same when
 * that is renamed or moved, and does not give away the id it is made from.
 */
export const createSiteKey = (rootId: string, ...parts: string[]) =>
  createHash('sha256')
    .update([rootId, ...parts].join('\n'))
    .digest('hex')
    .slice(0, 20);

/** A name every system can unpack. The key before it keeps it unique. */
const toFileName = (name: string) => {
  const clean = name
    .toWellFormed()
    .normalize('NFC')
    .replace(forbiddenInNames, '_');
  const dot = clean.lastIndexOf('.');
  const extension = dot > 0 ? [...clean.slice(dot)].slice(0, 12).join('') : '';
  const stem = dot > 0 ? clean.slice(0, dot) : clean;
  return ([...stem].slice(0, 40).join('').trim() + extension).replace(
    /[. ]+$/,
    ''
  );
};

/**
 * Finds everything that belongs in the export of one page, folder, database or
 * row: what is under it, as far as this person may read it, and of each
 * database only the rows that a view shows.
 *
 * A database shown on an exported page counts too, even when it is kept
 * elsewhere. Its rows come with their own pages, but not with what is under
 * those.
 */
export const readSite = async (
  { canRead, canTakeFile, seesPeople }: SiteReader,
  workspaceId: string,
  userId: string,
  rootId: string,
  options: SiteOptions,
  signal?: AbortSignal
): Promise<Site> => {
  const readTree = async (id: string): Promise<Node[] | null> => {
    if (!(await canReadChatNode(workspaceId, id))) return null;
    const rows = await fetchNodeTree(id);
    if (
      rows.at(-1)?.id !== id ||
      rows.some((row) => row.workspace_id !== workspaceId)
    )
      return null;
    const tree = rows.map(mapNode);
    return (await canRead(tree)) ? tree : null;
  };

  const rootTree = await readTree(rootId);
  const root = rootTree?.at(-1);
  if (
    !rootTree ||
    !root ||
    (root.type !== 'page' &&
      root.type !== 'folder' &&
      root.type !== 'database' &&
      root.type !== 'record')
  )
    throw new SiteUnavailableError('The page is unavailable.');

  const rollups = createRollupReader(readTree);
  const site: Site = {
    rootId,
    workspaceId,
    entries: new Map(),
    databases: new Map(),
    files: new Map(),
    people: new Map(),
    namedPeople: new Set(),
    peopleHidden: !seesPeople,
    unreadableDatabases: 0,
    rollupTrees: rollups.used,
    rootRecord: null,
  };
  const turns = createTurns();
  const keyOf = (...parts: string[]) => createSiteKey(rootId, ...parts);
  const queue = new Set<SiteEntry>();
  const embeds: { databaseId: string; viewId: string | null }[] = [];

  const addEntry = (
    node: Node,
    tree: Node[],
    parentId: string | null,
    followed: boolean
  ): SiteEntry => {
    const known = site.entries.get(node.id);
    if (known) {
      // Found under a page after a link to it had been found.
      if (followed && !known.followed) {
        known.followed = true;
        known.parentId = parentId;
        queue.add(known);
      }
      return known;
    }
    const entry: SiteEntry = {
      id: node.id,
      kind: node.type as SiteEntry['kind'],
      name: ('name' in node && node.name) || 'Untitled',
      path: node.id === rootId ? 'index.html' : `pages/${keyOf(node.id)}.html`,
      parentId,
      children: new Set(),
      files: new Set(),
      covers: {},
      followed,
      tree,
    };
    site.entries.set(node.id, entry);
    queue.add(entry);
    return entry;
  };

  const addFile = (node: Node, entry: SiteEntry): void => {
    if (node.type !== 'file') return;
    entry.files.add(node.id);
    if (site.files.has(node.id)) return;
    site.files.set(node.id, {
      id: node.id,
      node,
      parentId: entry.id,
      name: node.name,
      mimeType: node.mimeType,
      subtype: node.subtype,
      size: node.size,
      // Another version has another name, so that it never takes the place of
      // one that an earlier page still shows.
      path: `files/${keyOf(node.id, node.version)}-${toFileName(node.name)}`,
      stored: null,
      source: '',
      ...(node.status !== FileStatus.Ready && {
        problem: 'It was never uploaded completely',
      }),
    });
  };

  const select = async (id: string) => {
    const entry = site.entries.get(id)!;
    const found = site.databases.get(id)!;
    found.selected = await selectViews({
      turns,
      fields: found.fields,
      views: found.views,
      records: [...found.records.values()],
      userId,
      embeddedViewIds: found.embeddedViewIds,
      ...(options.everything && {
        everything: { name: 'All rows and columns' },
      }),
    });
    found.pageCovers = new Set(
      found.selected.views.flatMap(({ gallery, recordIds }) =>
        gallery?.cover === 'page-cover' ? recordIds : []
      )
    );
    for await (const recordId of inTurns(
      found.selected.records.keys(),
      turns
    )) {
      signal?.throwIfAborted();
      const node = found.recordNodes.get(recordId)!;
      // Again when the views change, since they decide which cover it needs.
      queue.add(addEntry(node, [...entry.tree, node], id, entry.followed));
    }
  };

  const loadDatabase = async (entry: SiteEntry) => {
    const node = entry.tree.at(-1);
    if (node?.type !== 'database') return;
    if (site.databases.has(entry.id)) return select(entry.id);
    const viewRows = await database
      .selectFrom('nodes')
      .selectAll()
      .where('workspace_id', '=', workspaceId)
      .where('parent_id', '=', entry.id)
      .where('type', '=', 'database_view')
      .execute();
    const records = new Map<string, SiteRecord>();
    const recordNodes = new Map<string, Node>();
    for (let after = ''; ; ) {
      signal?.throwIfAborted();
      const rows = await database
        .selectFrom('nodes')
        .selectAll()
        .where('workspace_id', '=', workspaceId)
        .where('parent_id', '=', entry.id)
        .where('type', '=', 'record')
        .where('id', '>', after)
        .orderBy('id', 'asc')
        .limit(RECORD_BATCH)
        .execute();
      const added: { node: RecordNode; record: SiteRecord }[] = [];
      for await (const row of inTurns(rows, turns)) {
        const recordNode = mapNode(row);
        const record = toRecord(recordNode);
        if (
          !record ||
          recordNode.type !== 'record' ||
          recordNode.databaseId !== entry.id ||
          !(await canRead([...entry.tree, recordNode]))
        )
          continue;
        records.set(record.id, record);
        recordNodes.set(record.id, recordNode);
        added.push({ node: recordNode, record });
      }
      await rollups.addTo(node, added);
      if (rows.length < RECORD_BATCH) break;
      after = rows.at(-1)!.id;
    }
    site.databases.set(entry.id, {
      fields: node.fields,
      nameField: node.nameField?.name ?? 'Name',
      views: viewRows.flatMap(({ id, attributes }) =>
        attributes.type === 'database_view' ? [{ ...attributes, id }] : []
      ),
      records,
      rollupNotes: await rollups.describe(node),
      recordNodes,
      embeddedViewIds: new Set(),
      selected: { views: [], records: new Map() },
      pageCovers: new Set(),
    });
    await select(entry.id);
  };

  const visit = async (batch: SiteEntry[]) => {
    const ids = batch.map(({ id }) => id);
    const followedIds = batch
      .filter(({ followed }) => followed)
      .map(({ id }) => id);
    const childrenOf = async (parents: string[], kinds: Node['type'][]) =>
      parents.length
        ? await database
            .selectFrom('nodes')
            .selectAll()
            .where('workspace_id', '=', workspaceId)
            .where('parent_id', 'in', parents)
            .where('type', 'in', kinds)
            .orderBy('id', 'asc')
            .execute()
        : [];
    const [bodies, nodeRows, fileRows] = await Promise.all([
      readBodies(workspaceId, ids),
      childrenOf(followedIds, ['page', 'folder', 'database']),
      childrenOf(ids, ['file']),
    ]);
    for (const row of nodeRows) {
      const parent = site.entries.get(row.parent_id!)!;
      const node = mapNode(row);
      const tree = [...parent.tree, node];
      if (!(await canRead(tree))) continue;
      parent.children.add(node.id);
      addEntry(node, tree, parent.id, true);
    }
    const files = Map.groupBy(fileRows, (row) => row.parent_id);
    for (const entry of batch) {
      const body = bodies.get(entry.id) ?? null;
      const node = entry.tree.at(-1);
      const pageCovers =
        entry.kind === 'record' &&
        site.databases.get(entry.parentId ?? '')?.pageCovers.has(entry.id);
      const images: { id: string; order: string }[] = [];
      for (const row of files.get(entry.id) ?? []) {
        const file = mapNode(row);
        if (file.type !== 'file') continue;
        const inBody = body && isSharedFileBlock(body, entry.id, file.id);
        const isImage =
          file.subtype === 'image' && file.status === FileStatus.Ready;
        if (inBody && isImage)
          images.push({ id: file.id, order: file.index ?? file.createdAt });
        const isCover =
          pageCovers &&
          isImage &&
          node?.type === 'record' &&
          node.coverFileId === file.id;
        if (isCover) entry.covers['page-cover'] = file.id;
        if (
          inBody ||
          isCover ||
          // A folder shows its files itself, without a body.
          (entry.kind === 'folder' && file.status === FileStatus.Ready)
        )
          addFile(file, entry);
      }
      images.sort((a, b) =>
        a.order === b.order
          ? a.id < b.id
            ? -1
            : 1
          : a.order < b.order
            ? -1
            : 1
      );
      entry.covers['first-image'] = images[0]?.id;
      for (const block of Object.values(body?.blocks ?? {})) {
        const { sourceDatabaseId, sourceViewId } = block.attrs ?? {};
        if (
          block.type === 'database' &&
          typeof sourceDatabaseId === 'string' &&
          sourceDatabaseId
        )
          embeds.push({
            databaseId: sourceDatabaseId,
            viewId: typeof sourceViewId === 'string' ? sourceViewId : null,
          });
      }
      if (entry.kind === 'database') await loadDatabase(entry);
    }
  };

  addEntry(root, rootTree, null, true);
  if (root.type === 'record') {
    const parent = rootTree.at(-2);
    const record = toRecord(root);
    if (parent?.type === 'database' && record) {
      await rollups.addTo(parent, [{ node: root, record }]);
      site.rootRecord = {
        record,
        rollupNotes: await rollups.describe(parent),
        nameField: parent.nameField?.name ?? 'Name',
        fields: Object.values(parent.fields).sort((a, b) =>
          a.index < b.index ? -1 : a.index > b.index ? 1 : 0
        ),
      };
    }
  }

  const unavailable = new Set<string>();
  while (queue.size || embeds.length) {
    signal?.throwIfAborted();
    if (queue.size) {
      const batch = [...queue.values().take(BATCH)];
      for (const entry of batch) queue.delete(entry);
      await visit(batch);
      continue;
    }
    // What lies under the page is settled first, so that a database found both
    // ways is taken as the one under the page.
    const { databaseId, viewId } = embeds.shift()!;
    if (unavailable.has(databaseId)) continue;
    if (!site.entries.has(databaseId)) {
      const tree = await readTree(databaseId);
      const node = tree?.at(-1);
      if (!tree || node?.type !== 'database') {
        unavailable.add(databaseId);
        continue;
      }
      await loadDatabase(addEntry(node, tree, null, false));
    }
    const found = site.databases.get(databaseId);
    if (
      found &&
      viewId &&
      !found.embeddedViewIds.has(viewId) &&
      found.views.some(({ id, inline }) => id === viewId && inline)
    ) {
      found.embeddedViewIds.add(viewId);
      await select(databaseId);
    }
  }

  await readUploads(site, options, canTakeFile, signal);
  site.unreadableDatabases = unavailable.size;
  if (!seesPeople) return site;
  const users = await database
    .selectFrom('users')
    .select(['id', 'name', 'custom_name'])
    .where('workspace_id', '=', workspaceId)
    .execute();
  for (const user of users)
    site.people.set(user.id, user.custom_name || user.name);
  return site;
};

/** Finds out where the bytes of the files are, and which are left out. */
const readUploads = async (
  site: Site,
  { maxFileSize }: SiteOptions,
  canTakeFile: SiteReader['canTakeFile'],
  signal?: AbortSignal
) => {
  const waiting = [...site.files.values()].filter(({ problem }) => !problem);
  for (let start = 0; start < waiting.length; start += LOOKUP_BATCH) {
    signal?.throwIfAborted();
    const part = waiting.slice(start, start + LOOKUP_BATCH);
    const rows = await database
      .selectFrom('uploads')
      .select([
        'file_id',
        'size',
        'uploaded_at',
        'created_by',
        'version_id',
        ...storedFileColumns,
      ])
      .where('workspace_id', '=', site.workspaceId)
      .where(
        'file_id',
        'in',
        part.map(({ id }) => id)
      )
      .execute();
    const byId = new Map(rows.map((row) => [row.file_id, row]));
    for (const file of part) {
      const upload = byId.get(file.id);
      if (!upload?.uploaded_at) {
        file.problem = 'Its content is not on the server';
        continue;
      }
      // The driver hands out a bigint as text.
      file.size = Number(upload.size);
      if (maxFileSize !== null && file.size > maxFileSize) {
        file.problem = 'Left out of this export';
        file.omitted = true;
        continue;
      }
      const allowed = await canTakeFile({
        tree: [...site.entries.get(file.parentId)!.tree, file.node],
        createdBy: upload.created_by,
      });
      if (!allowed) {
        file.problem = 'Downloading it is not allowed';
        continue;
      }
      file.stored = upload;
      file.source = createSiteKey(
        site.rootId,
        file.id,
        upload.version_id,
        String(file.size)
      );
    }
  }
};
