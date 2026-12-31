import { strToU8, Zip, ZipPassThrough } from 'fflate';

import type { LocalNode, LocalSpaceNode } from '@colanode/client/types';
import {
  compareString,
  getIdType,
  IdType,
  previousFields,
  TRANSFER_ORIGIN_KEY,
  type FieldAttributes,
  type PageExportChild,
  type PageExportFile,
  type PageExportSnapshot,
  type RichTextContent,
} from '@colanode/core';
import { DownloadRefusedError } from '@colanode/ui/lib/download-refused';
import { RequestLimitError } from '@colanode/ui/lib/request-limit';
import { sortSpaceChildren } from '@colanode/ui/lib/spaces';

import { fitBody } from './document-schema';
import {
  formatMegabytes,
  TRANSFER_FORMAT,
  TRANSFER_MANIFEST,
  TRANSFER_VERSION,
  TRANSFER_WORKSPACE_VERSION,
  transferLimits,
  type TransferBlock,
  type TransferManifest,
  type TransferNode,
  type TransferNote,
  type TransferOutside,
  type TransferPerson,
  type TransferSpace,
  type TransferView,
} from './format';
import {
  bodyReferences,
  filterReferences,
  fitsField,
  mapValue,
  readBlockIcon,
  type SourceAddress,
} from './mapping';

const PARALLEL_READS = 4;

export type CollectOptions = {
  source: SourceAddress;
  read: (
    id: string,
    offset: number,
    signal?: AbortSignal
  ) => Promise<PageExportSnapshot>;
  /** Names of nodes outside the export that this person can read. */
  findNodes: (ids: string[]) => Promise<TransferOutside[]>;
  findPeople: (ids: string[]) => Promise<TransferPerson[]>;
  onProgress?: (nodes: number) => void;
  signal?: AbortSignal;
  limits?: Partial<typeof transferLimits>;
  /** Takes only these rows of the database, with what is below them. */
  rows?: readonly string[];
};

export type TransferDraft = {
  manifest: TransferManifest;
  fileBytes: number;
};

/** The blocks a reader sees, parents first and siblings in their order. */
export const reachableBlocks = (
  documentId: string,
  content: RichTextContent
): TransferBlock[] => {
  const children = new Map<string, TransferBlock[]>();
  for (const block of Object.values(content.blocks)) {
    const siblings = children.get(block.parentId);
    if (siblings) siblings.push(block);
    else children.set(block.parentId, [block]);
  }
  for (const siblings of children.values())
    siblings.sort((a, b) => compareString(a.index, b.index));

  const blocks: TransferBlock[] = [];
  const seen = new Set([documentId]);
  const pending = [...(children.get(documentId) ?? [])].reverse();
  while (pending.length > 0) {
    const block = pending.pop()!;
    if (seen.has(block.id)) continue;
    seen.add(block.id);
    blocks.push(block);
    pending.push(...[...(children.get(block.id) ?? [])].reverse());
  }
  return blocks;
};

/** Children in the order the sidebar shows them. */
const sortChildren = (children: PageExportChild[]) =>
  sortSpaceChildren(
    {
      children: Object.fromEntries(
        children.flatMap(({ id, index }) =>
          index ? [[id, { id, index }]] : []
        )
      ),
    } as LocalSpaceNode,
    children as unknown as LocalNode[]
  ) as unknown as PageExportChild[];

const readWhole = async (id: string, options: CollectOptions) => {
  const changed = () =>
    new Error('The content changed while it was read. Please try again.');
  const item = await options.read(id, 0, options.signal);
  if (item.id !== id) throw changed();
  if (!item.transfer)
    throw new Error('The server is too old to write a Tsuzunowa file.');
  const children = new Map(item.children.map((child) => [child.id, child]));
  let offset = item.nextOffset;
  while (offset !== null) {
    options.signal?.throwIfAborted();
    const page = await options.read(id, offset, options.signal);
    if (
      page.id !== id ||
      (page.nextOffset !== null && page.nextOffset <= offset)
    )
      throw changed();
    for (const child of page.children) children.set(child.id, child);
    offset = page.nextOffset;
  }
  return { ...item, children: sortChildren([...children.values()]) };
};

/** The database itself, holding only the rows somebody chose. */
const readWithRows = async (
  id: string,
  rows: readonly string[],
  options: CollectOptions
) => {
  const item = await options.read(id, 0);
  if (item.id !== id || item.kind !== 'database')
    throw new Error('Rows can only be exported from a database.');
  if (!item.transfer)
    throw new Error('The server is too old to write a Tsuzunowa file.');
  return {
    ...item,
    // The name is known once the row itself is read.
    children: [...new Set(rows)]
      .sort(compareString)
      .map((row) => ({ id: row, name: '', kind: 'record' as const })),
  };
};

/** The pages to begin with, and the space each of them is in, if any. */
type Roots = ReadonlyMap<string, string | null>;

const readTree = async (roots: Roots, options: CollectOptions) => {
  const limits = { ...transferLimits, ...options.limits };
  const items = new Map<string, PageExportSnapshot>();
  const parents = new Map(roots);
  let level = [...roots.keys()];
  for (let depth = 1; level.length > 0; depth++) {
    if (depth > limits.depth)
      throw new Error(
        `Pages are nested more than ${limits.depth} levels deep.`
      );
    const next: string[] = [];
    for (let start = 0; start < level.length; start += PARALLEL_READS) {
      options.signal?.throwIfAborted();
      const read = await Promise.all(
        level
          .slice(start, start + PARALLEL_READS)
          .map((id) =>
            roots.has(id) && options.rows
              ? readWithRows(id, options.rows, options)
              : readWhole(id, options)
          )
      );
      for (const item of read) {
        items.set(item.id, item);
        for (const child of item.children) {
          if (parents.has(child.id)) continue;
          parents.set(child.id, item.id);
          next.push(child.id);
        }
      }
      if (parents.size > limits.nodes)
        throw new Error(
          `There are more than ${limits.nodes.toLocaleString('en')} pages and rows here. Export a smaller part.`
        );
      options.onProgress?.(items.size);
    }
    level = next;
  }

  const order: string[] = [];
  const pending = [...roots.keys()].reverse();
  while (pending.length > 0) {
    const id = pending.pop()!;
    order.push(id);
    pending.push(
      ...items
        .get(id)!
        .children.filter((child) => parents.get(child.id) === id)
        .map((child) => child.id)
        .reverse()
    );
  }
  return order.map((id) => ({
    item: items.get(id)!,
    parentId: parents.get(id)!,
  }));
};

/** Reads everything but the attachments, whose sizes are known afterwards. */
export const collectTransfer = async (
  rootId: string,
  options: CollectOptions
): Promise<TransferDraft> => {
  const tree = await readTree(new Map([[rootId, null]]), options);
  if (tree[0]!.item.kind === 'record')
    throw new Error('Export the database this row belongs to.');
  return collectTree(tree, options);
};

/** A space, with the pages right below it. */
export type SpaceSource = Omit<TransferSpace, 'parentId'> & {
  pages: PageExportChild[];
};

/** Reads whole spaces, to make a workspace of their own from them. */
export const collectWorkspace = async (
  sources: readonly SpaceSource[],
  options: Omit<CollectOptions, 'rows'>
): Promise<TransferDraft> => {
  const limits = { ...transferLimits, ...options.limits };
  const roots = new Map<string, string>();
  const spaces = sources.map(({ pages, ...space }): TransferSpace => {
    const indexes = new Map(space.children.map(({ id, index }) => [id, index]));
    const placed = pages.map((page) => ({
      ...page,
      index: indexes.get(page.id),
    }));
    for (const { id } of sortChildren(placed)) roots.set(id, space.id);
    return { ...space, parentId: null };
  });
  const tree = await readTree(roots, {
    ...options,
    limits: { ...limits, nodes: limits.nodes - spaces.length },
  });
  return collectTree(tree, options, spaces);
};

const collectTree = async (
  tree: Awaited<ReturnType<typeof readTree>>,
  options: CollectOptions,
  spaces?: TransferSpace[]
): Promise<TransferDraft> => {
  const limits = { ...transferLimits, ...options.limits };

  const nodes: TransferNode[] = [];
  const files: TransferManifest['files'] = [];
  const icons = new Set<string>();
  const notes: TransferNote[] = [];
  const nodeRefs = new Set<string>();
  const viewRefs = new Set<string>();
  const personRefs = new Set<string>();
  const databases = new Map<string, Record<string, FieldAttributes>>();
  const included = new Set([
    ...(spaces ?? []).map(({ id }) => id),
    ...tree.map(({ item }) => item.id),
  ]);
  const unavailable = new Set<string>();

  const addIcon = (avatar: string | null | undefined) => {
    if (avatar && getIdType(avatar) === IdType.Avatar) icons.add(avatar);
  };

  spaces?.forEach(({ avatar }) => addIcon(avatar));

  const readBody = (item: PageExportSnapshot) => {
    if (!item.content) return undefined;
    const { blocks, repairs } = fitBody(
      item.id,
      reachableBlocks(item.id, item.content)
    );
    for (const repair of repairs) notes.push({ ...repair, nodeId: item.id });
    const references = bodyReferences(blocks, options.source);
    references.nodes.forEach((id) => nodeRefs.add(id));
    references.views.forEach((id) => viewRefs.add(id));
    if (references.unfinishedUploads > 0)
      notes.push({
        code: 'unfinished-upload',
        nodeId: item.id,
        count: references.unfinishedUploads,
      });
    const held = new Set(item.transfer!.files.map((file) => file.id));
    for (const id of references.files) {
      if (held.has(id)) continue;
      unavailable.add(id);
      notes.push({ code: 'file-unavailable', nodeId: item.id });
    }
    for (const block of blocks) addIcon(readBlockIcon(block));
    return [...blocks];
  };

  const readValues = (item: PageExportSnapshot, parentId: string) => {
    const fields = databases.get(parentId) ?? {};
    const values: Extract<TransferNode, { kind: 'record' }>['values'] = {};
    for (const [id, value] of Object.entries(item.values ?? {})) {
      const field = fields[id];
      const isEmpty =
        value.value === '' ||
        (Array.isArray(value.value) && value.value.length === 0);
      if (isEmpty) continue;
      if (!field) {
        notes.push({ code: 'value-without-column', nodeId: item.id });
        continue;
      }
      if (!fitsField(field, value)) {
        notes.push({
          code: 'unsupported-value',
          nodeId: item.id,
          detail: field.name,
        });
        continue;
      }
      // An option that was deleted is not shown either.
      const kept = mapValue(field, value, {
        option: (option) =>
          'options' in field && field.options?.[option] ? option : null,
        node: (node) => {
          nodeRefs.add(node);
          return node;
        },
        person: (person) => {
          personRefs.add(person);
          return person;
        },
      }).value;
      if (kept) values[id] = kept;
    }
    return values;
  };

  for (const { item, parentId } of tree) {
    const { transfer } = item;
    if (!transfer) continue;
    const base = {
      id: item.id,
      ...(transfer.originId && { originId: transfer.originId }),
      parentId,
      name: item.name,
      ...(transfer.avatar && { avatar: transfer.avatar }),
      createdAt: transfer.createdAt,
      updatedAt: transfer.updatedAt,
    };
    addIcon(transfer.avatar);
    addFiles(files, item.id, transfer.files);

    if (item.kind === 'database') {
      const fields = item.fields ?? {};
      databases.set(
        item.id,
        Object.fromEntries(
          Object.values(fields)
            .flatMap((field) => [field, ...previousFields(field)])
            .map((field) => [field.id, field])
        )
      );
      for (const field of Object.values(fields))
        if (field.type === 'relation' && field.databaseId)
          nodeRefs.add(field.databaseId);
      const views: TransferView[] = (transfer.views ?? []).map(
        ({ type: _type, parentId: _parentId, metadata, ...view }) => {
          const originId = metadata?.[TRANSFER_ORIGIN_KEY];
          return { ...view, ...(originId && { originId }) };
        }
      );
      for (const view of views)
        for (const filter of Object.values(view.filters ?? {}).flatMap(
          (entry) => (entry.type === 'group' ? entry.filters : [entry])
        )) {
          const references = filterReferences(fields[filter.fieldId], filter);
          references.people.forEach((id) => personRefs.add(id));
          references.nodes.forEach((id) => nodeRefs.add(id));
        }
      nodes.push({
        ...base,
        kind: 'database',
        ...(item.nameField && { nameField: item.nameField }),
        ...(transfer.locked && { locked: true }),
        fields: Object.values(fields).sort(
          (a, b) => compareString(a.index, b.index) || compareString(a.id, b.id)
        ),
        views,
      });
    } else if (item.kind === 'record') {
      const body = readBody(item);
      nodes.push({
        ...base,
        kind: 'record',
        ...(transfer.coverFileId &&
          transfer.files.some((file) => file.id === transfer.coverFileId) && {
            coverFileId: transfer.coverFileId,
          }),
        values: readValues(item, parentId!),
        ...(body && { body }),
      });
    } else if (item.kind === 'folder') nodes.push({ ...base, kind: 'folder' });
    else {
      const body = readBody(item);
      nodes.push({
        ...base,
        kind: 'page',
        ...(transfer.locked && { locked: true }),
        ...(body && { body }),
      });
    }
  }

  // A view that only draws a block means nothing without that block.
  for (const node of nodes) {
    if (node.kind !== 'database') continue;
    const views = node.views.filter(
      (view) => !view.inline || viewRefs.has(view.id)
    );
    if (views.length < node.views.length)
      notes.push({
        code: 'inline-view-unused',
        nodeId: node.id,
        count: node.views.length - views.length,
      });
    node.views = views;
    views.forEach((view) => addIcon(view.avatar));
  }

  const fileBytes = files.reduce((sum, file) => sum + file.size, 0);
  if (files.length > limits.files)
    throw new Error(
      `There are ${files.length.toLocaleString('en')} attachments here, and one file holds ${limits.files.toLocaleString('en')}. Export a smaller part.`
    );
  if (fileBytes > limits.fileBytes)
    throw new Error(
      `The attachments come to ${formatMegabytes(fileBytes)}, and one file holds ${formatMegabytes(limits.fileBytes)}. Export a smaller part.`
    );

  const outsideIds = [...nodeRefs, ...unavailable].filter(
    (id) => !included.has(id)
  );
  options.signal?.throwIfAborted();
  const [outside, people] = await Promise.all([
    outsideIds.length > 0 ? options.findNodes(outsideIds) : [],
    personRefs.size > 0 ? options.findPeople([...personRefs]) : [],
  ]);
  options.signal?.throwIfAborted();

  return {
    fileBytes,
    manifest: {
      format: TRANSFER_FORMAT,
      version: spaces ? TRANSFER_WORKSPACE_VERSION : TRANSFER_VERSION,
      exportedAt: new Date().toISOString(),
      source: options.source,
      ...(spaces && { spaces }),
      nodes,
      files,
      // The type is known once the image is read.
      icons: [...icons].map((id, position) => ({
        id,
        mimeType: 'image/png',
        size: 0,
        path: `files/${files.length + position + 1}`,
      })),
      people,
      outside,
      notes,
    },
  };
};

const addFiles = (
  files: TransferManifest['files'],
  parentId: string,
  added: PageExportFile[]
) => {
  for (const file of added)
    files.push({
      id: file.id,
      parentId,
      name: file.name,
      mimeType: file.mimeType,
      subtype: file.subtype,
      size: file.size,
      path: `files/${files.length + 1}`,
    });
};

const iconTypes: readonly string[] = ['image/png', 'image/jpeg', 'image/webp'];
type IconType = TransferManifest['icons'][number]['mimeType'];

const readIconType = (bytes: Uint8Array, type: string): IconType | null => {
  // A browser names the type of a file it kept by the name of the file, and
  // every icon is kept as .jpeg.
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
  if (bytes[0] === 0x52 && bytes[8] === 0x57) return 'image/webp';
  return iconTypes.includes(type) ? (type as IconType) : null;
};

/** Downloads the attachments and writes the file. */
export const writeTransfer = async (
  draft: TransferDraft,
  options: {
    includeEmails: boolean;
    readFile: (id: string, signal?: AbortSignal) => Promise<Blob>;
    readIcon: (id: string, signal?: AbortSignal) => Promise<Blob | null>;
    onProgress?: (done: number, total: number) => void;
    signal?: AbortSignal;
  }
): Promise<{ blob: Blob; notes: TransferNote[] }> => {
  const { signal } = options;
  // Nothing can be read any more, which says nothing about this attachment.
  const isOver = (cause: unknown) =>
    signal?.aborted || cause instanceof RequestLimitError;
  const manifest = structuredClone(draft.manifest);
  if (!options.includeEmails)
    manifest.people = manifest.people.map(({ id, name }) => ({ id, name }));

  // Handed on piece by piece, so the archive is never one block of memory.
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let failure: Error | null = null;
  const zip = new Zip((error, chunk) => {
    if (error) failure = error;
    else parts.push(chunk as Uint8Array<ArrayBuffer>);
  });
  const add = (path: string, bytes: Uint8Array) => {
    const entry = new ZipPassThrough(path);
    zip.add(entry);
    entry.push(bytes, true);
    if (failure) throw failure;
  };

  const total = manifest.files.length + manifest.icons.length;
  let done = 0;
  const files: TransferManifest['files'] = [];
  let reason: unknown;
  let refused = false;
  for (const file of manifest.files) {
    signal?.throwIfAborted();
    try {
      const blob = await options.readFile(file.id, signal).catch((cause) => {
        if (isOver(cause) || cause instanceof DownloadRefusedError) throw cause;
        return options.readFile(file.id, signal);
      });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      signal?.throwIfAborted();
      add(file.path, bytes);
      files.push({ ...file, size: bytes.length });
    } catch (cause) {
      if (failure || isOver(cause)) throw cause;
      // One attachment that is gone should not hold back everything else.
      // Neither should one that may not be downloaded, however many there are.
      if (cause instanceof DownloadRefusedError) refused = true;
      else reason = cause;
      manifest.outside.push({ id: file.id, name: file.name, kind: 'file' });
      manifest.notes.push({
        code: 'file-unavailable',
        nodeId: file.parentId,
        detail: file.name,
      });
    }
    options.onProgress?.(++done, total);
  }
  if (files.length === 0 && manifest.files.length > 0 && !refused) throw reason;
  manifest.files = files;

  const icons: TransferManifest['icons'] = [];
  for (const icon of manifest.icons) {
    signal?.throwIfAborted();
    const blob = await options.readIcon(icon.id, signal).catch(() => null);
    const bytes = blob && new Uint8Array(await blob.arrayBuffer());
    signal?.throwIfAborted();
    const mimeType = bytes && readIconType(bytes, blob.type);
    if (bytes && mimeType) {
      add(icon.path, bytes);
      icons.push({ ...icon, mimeType, size: bytes.length });
    } else {
      for (const node of [...(manifest.spaces ?? []), ...manifest.nodes]) {
        const views = 'views' in node ? node.views : [];
        const users = [node, ...views];
        for (const user of users.filter(({ avatar }) => avatar === icon.id)) {
          delete user.avatar;
          manifest.notes.push({ code: 'icon-unavailable', nodeId: node.id });
        }
        for (const block of 'body' in node ? (node.body ?? []) : []) {
          if (readBlockIcon(block) !== icon.id) continue;
          block.attrs = { ...block.attrs, icon: null };
          manifest.notes.push({ code: 'icon-unavailable', nodeId: node.id });
        }
      }
    }
    options.onProgress?.(++done, total);
  }
  manifest.icons = icons;

  const json = strToU8(JSON.stringify(manifest));
  if (json.length > transferLimits.manifestBytes)
    throw new Error(
      `The text comes to ${formatMegabytes(json.length)}, and one file holds ${formatMegabytes(transferLimits.manifestBytes)}. Export a smaller part.`
    );
  add(TRANSFER_MANIFEST, json);
  zip.end();
  if (failure) throw failure;
  return {
    blob: new Blob(parts, { type: 'application/zip' }),
    notes: manifest.notes,
  };
};
