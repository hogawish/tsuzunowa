import { HTTPError } from 'ky';
import { z } from 'zod/v4';

import {
  collectContentDatabases,
  collectContentFiles,
  duplicateContent,
  planBlockIds,
} from '@colanode/client/lib/duplicate-content';
import { mapRecordFields } from '@colanode/client/lib/map-record-fields';
import { mapNode } from '@colanode/client/lib/mappers';
import { readRetryAfter } from '@colanode/client/lib/retry-after';
import { fetchNode, fetchNodeTree } from '@colanode/client/lib/utils';
import {
  MutationError,
  MutationErrorCode,
  NodeDuplicateMutationOutput,
  NodeDuplicateReport,
} from '@colanode/client/mutations';
import type { PreparedNode } from '@colanode/client/services/workspaces/node-service';
import { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import {
  LocalFileNode,
  LocalFolderNode,
  LocalNode,
  LocalPageNode,
  LocalRecordNode,
} from '@colanode/client/types/nodes';
import {
  BODY_FORM,
  bodySnapshotsOutputSchema,
  bodySnapshotsPageSize,
  type BodySnapshotsInput,
  type BodyState,
  compareString,
  createDebugger,
  FileAttributes,
  FieldValue,
  FileStatus,
  FolderAttributes,
  generateId,
  IdType,
  PageAttributes,
  RecordAttributes,
  RichTextContent,
  richTextContentSchema,
  WorkspaceStatus,
} from '@colanode/core';
import { decodeState, YDoc } from '@colanode/crdt';

import { checkSource, checkAttachment, verifyCopy } from './verify-copy';

const debug = createDebugger('desktop:service:node-duplicate');

// A browser tab gives up on an answer after 25 seconds.
const ANSWER_WITHIN = 10_000;
// How long an answer nobody has asked for yet is kept.
const KEEP_ANSWER = 5 * 60_000;
const PARALLEL_FILES = 4;
// One body travels in one request, and the server refuses one over 10 MiB.
// The update grows by a third when it is written as text.
const MAX_BODY_UPDATE_BYTES = 6 * 1024 * 1024;
// Everything is read before anything is written, so there is an end to how
// much one copy can hold.
const MAX_CHILDREN = 200;
const PARALLEL_BODIES = 4;
// How long what was read ahead for a copy counts as the latest.
const KEEP_PREPARED = 2 * 60_000;
// Without a time from the server, and the longest that one is believed.
const DEFAULT_WAIT = 15_000;
const MAX_WAIT = 90_000;
const WAITS_FOR_SERVER = 5;

type SourceNode = LocalPageNode | LocalRecordNode;
type ChildNode = LocalPageNode | LocalFolderNode;

/** One node of the copy: the source itself, or a page or folder under it. */
type Item = {
  id: string;
  source: SourceNode | ChildNode;
  attributes: PageAttributes | RecordAttributes | FolderAttributes;
};

type FileCopy = {
  id: string;
  /** The copy that holds this one. */
  parentId: string;
  source: LocalFileNode;
  size: number;
};

type Assembled = {
  nodes: PreparedNode[];
  bodies: { id: string; content: RichTextContent; update: Uint8Array }[];
  files: FileCopy[];
  missingFiles: string[];
  databases: string[];
};

const snapshotSchema = z.object({
  mode: z.enum(['crdt', 'shared']),
  revision: z.string().nullable(),
  state: z.string().nullable(),
});

/** How long the server wants no more requests, when that is what it said. */
const readServerWait = (error: unknown): number | null =>
  error instanceof HTTPError && error.response.status === 429
    ? Math.min(
        Math.max(readRetryAfter(error.response.headers) ?? DEFAULT_WAIT, 1_000),
        MAX_WAIT
      )
    : null;

const inParallel = async <T, R>(
  items: T[],
  limit: number,
  work: (item: T) => Promise<R>
): Promise<R[]> => {
  const results: R[] = [];
  let next = 0;
  let failed = false;
  const run = async () => {
    while (next < items.length && !failed) {
      const index = next++;
      try {
        results[index] = await work(items[index]!);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: limit }, run));
  return results;
};

/** Ids that sort in the order they are handed out. */
const orderedIds = (type: IdType, count: number): string[] =>
  Array.from({ length: count }, () => generateId(type)).sort(compareString);

const copyName = (name: string) => `${name.trim() || 'Untitled'} (copy)`;

/**
 * Copies a page or a record, with the pages and folders under it.
 *
 * Everything that can fail for a reason outside this device, such as reading
 * the latest body or fetching an attachment, happens before anything is
 * written. The copy is then written in one transaction, so there is either a
 * whole copy or none. When the pages under it cannot all be read, or are too
 * many, the page is copied without them and the answer says so.
 */
export class NodeDuplicateService {
  private readonly workspace: WorkspaceService;
  private readonly running = new Map<string, Promise<NodeDuplicateReport>>();
  private readonly answers = new Map<string, Promise<NodeDuplicateReport>>();
  /** What was read ahead for copies that are about to be made. */
  private readonly prepared = new Map<
    string,
    { until: number; body?: BodyState }
  >();

  constructor(workspace: WorkspaceService) {
    this.workspace = workspace;
  }

  public async duplicate(
    nodeId: string,
    duplicateId: string,
    parentId?: string,
    answerWithin = ANSWER_WITHIN
  ): Promise<NodeDuplicateMutationOutput> {
    let answer = this.answers.get(duplicateId);
    if (!answer) {
      // A second request for the same source and place while the first is at
      // work gets the same copy, not another one.
      const key = `${nodeId}>${parentId ?? ''}`;
      answer =
        this.running.get(key) ??
        this.start(
          key,
          this.copy(nodeId, duplicateId, parentId).finally(() =>
            // Many bodies would otherwise stay in memory together.
            this.prepared.delete(nodeId)
          )
        );
      this.answers.set(duplicateId, answer);
      const forget = () => {
        const timer = setTimeout(
          () => this.answers.delete(duplicateId),
          KEEP_ANSWER
        );
        // Do not keep a desktop process alive for this.
        if (typeof timer === 'object') timer.unref?.();
      };
      answer.then(forget, forget);
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), answerWithin);
    });
    try {
      const report = await Promise.race([answer, waited]);
      if (!report) return { status: 'running' };
      return { status: 'done', ...report };
    } catch (error) {
      // The failure has been told. The same id may be tried again.
      this.answers.delete(duplicateId);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Reads what the copies of these rows will need in a few requests. By itself
   * each copy asks the server at least twice, and a server takes 100 requests a
   * minute from one device unless it is set otherwise. What cannot be read here
   * is asked for by the copy itself.
   *
   * Returns how many milliseconds to wait before asking again, or 0.
   */
  public async prepare(nodeIds: string[]): Promise<number> {
    const { account, workspaceId, nodes, fileAhead } = this.workspace;
    const now = Date.now();
    for (const [id, { until }] of this.prepared)
      if (until <= now) this.prepared.delete(id);
    if (!account.server.isAvailable) return 0;

    const readable: string[] = [];
    for (const id of new Set(nodeIds))
      if (await this.workspace.canReadCachedNode(id)) readable.push(id);

    for (let i = 0; i < readable.length; i += bodySnapshotsPageSize) {
      const ids = readable.slice(i, i + bodySnapshotsPageSize);
      await Promise.all([
        nodes.catchUpNodes(ids),
        ...ids.map((id) => fileAhead?.fetch('parent', id)),
      ]);
      // The bodies come last. The two above do not tell when the server takes
      // no more requests, but then it refuses this one as well, and all of
      // them are asked for again.
      let states: BodyState[] = [];
      try {
        const body: BodySnapshotsInput = { ids };
        const answer = await account.client
          .post(`v1/workspaces/${workspaceId}/bodies/snapshots`, {
            json: body,
            retry: 0,
            timeout: 20_000,
          })
          .json<unknown>();
        states = bodySnapshotsOutputSchema.parse(answer).snapshots;
      } catch (error) {
        const wait = readServerWait(error);
        if (wait !== null) return wait;
        // A server from before this question was added, or out of reach.
        debug(`Could not read ${ids.length} bodies ahead: ${error}`);
      }
      const bodies = new Map(states.map((state) => [state.id, state]));
      const until = Date.now() + KEEP_PREPARED;
      for (const id of ids)
        this.prepared.set(id, { until, body: bodies.get(id) });
    }
    return 0;
  }

  /** What was read ahead, unless that is too long ago. */
  private readPrepared(nodeId: string) {
    const prepared = this.prepared.get(nodeId);
    return prepared && prepared.until > Date.now() ? prepared : undefined;
  }

  private start(
    key: string,
    copy: Promise<NodeDuplicateReport>
  ): Promise<NodeDuplicateReport> {
    const work = copy.finally(() => {
      this.running.delete(key);
    });
    // The tab that asked may be gone by the time this fails.
    work.catch((error) => debug(`Could not duplicate ${key}: ${error}`));
    this.running.set(key, work);
    return work;
  }

  private async copy(
    nodeId: string,
    duplicateId: string,
    targetId?: string
  ): Promise<NodeDuplicateReport> {
    const { database, nodes } = this.workspace;

    // Another tab may have taken over between two questions about one copy.
    if (await fetchNode(database, duplicateId)) {
      return {
        nodeId: duplicateId,
        missingFiles: [],
        copiedChildren: 0,
        skippedChildren: 0,
        childrenUnknown: false,
        skippedFields: [],
        sharesDatabases: false,
        databasesInSource: false,
      };
    }

    if (this.workspace.status === WorkspaceStatus.Readonly) {
      throw new MutationError(
        MutationErrorCode.WorkspaceReadonly,
        'This workspace is read-only.'
      );
    }

    // Refuse before reading anything when the copy could not be created.
    let source = await this.readSource(nodeId);
    const parentId = targetId ?? source.parentId;
    const tree = await this.readTarget(source, parentId);
    this.prepareNode(
      duplicateId,
      (await this.rootAttributes(source, parentId)).attributes,
      tree
    );

    if (
      this.workspace.account.server.isAvailable &&
      !this.readPrepared(nodeId)
    ) {
      await nodes.catchUpNodes([nodeId]);
      source = await this.readSource(nodeId);
    }
    const { attributes, skippedFields } = await this.rootAttributes(
      source,
      parentId
    );
    const root: Item = { id: duplicateId, source, attributes };
    const { children, complete } = await this.readChildren(root);

    let items = [root, ...children];
    let assembled: Assembled;
    try {
      assembled = await this.assemble(items, tree);
    } catch (error) {
      if (children.length === 0) throw error;
      debug(`Could not copy the pages under ${nodeId}: ${error}`);
      items = [root];
      assembled = await this.assemble(items, tree);
    }

    try {
      // Read before writing: once the copy exists nothing may fail.
      const skippedChildren = await this.countSkippedChildren(
        items,
        assembled.databases
      );
      const databasesInSource = await this.holdsAny(
        nodeId,
        assembled.databases
      );
      await this.write(assembled, items, tree);
      return {
        nodeId: duplicateId,
        missingFiles: assembled.missingFiles,
        copiedChildren: items.length - 1,
        skippedChildren,
        childrenUnknown: !complete,
        skippedFields,
        sharesDatabases: assembled.databases.length > 0,
        databasesInSource,
      };
    } finally {
      await this.discard(assembled.files);
    }
  }

  /** Reads and prepares all of the copy without writing any node. */
  private async assemble(items: Item[], tree: LocalNode[]): Promise<Assembled> {
    const { nodes, account } = this.workspace;
    if (items.length > 1 && account.server.isAvailable)
      await nodes.catchUpNodes(items.slice(1).map((item) => item.source.id));

    const contents = await inParallel(items, PARALLEL_BODIES, (item) =>
      item.source.type === 'folder'
        ? Promise.resolve(null)
        : this.readBody(item.source)
    );
    // All at once, so that they go in few requests.
    await Promise.all(
      items.map((item) =>
        this.workspace.fileAhead?.fetch('parent', item.source.id)
      )
    );
    const missing = new Map<string, string>();
    const missingFiles: string[] = [];
    const wanted: { parentId: string; source: LocalFileNode }[] = [];
    for (const [index, item] of items.entries()) {
      const content = contents[index];
      const found = content
        ? collectContentFiles(item.source.id, content)
        : { fileIds: [], unfinishedUploads: 0 };
      const read = await this.readFiles(item.source, found.fileIds);
      for (const source of read.sources)
        wanted.push({ parentId: item.id, source });
      for (const [id, name] of read.missing) {
        missing.set(id, name);
        missingFiles.push(name);
      }
      for (let i = 0; i < found.unfinishedUploads; i++)
        missingFiles.push('Unfinished upload');
    }

    const files: FileCopy[] = [];
    try {
      await this.copyFiles(wanted, tree[0]!.id, files, missing, missingFiles);
      files.sort((a, b) => compareString(a.id, b.id));

      // One page may show a file that another one shows as well. Each gets a
      // copy of its own.
      const fileIds = new Map(
        items.map((item) => [item.id, new Map<string, string>()])
      );
      for (const file of files)
        fileIds.get(file.parentId)!.set(file.source.id, file.id);
      const nodeIds = new Map(items.map((item) => [item.source.id, item.id]));

      const trees = new Map<string, LocalNode[]>();
      const prepared: PreparedNode[] = [];
      for (const item of items) {
        const parents = trees.get(item.attributes.parentId) ?? tree;
        const node = this.prepareNode(
          item.id,
          this.withFiles(item.attributes, fileIds.get(item.id)!),
          parents
        );
        prepared.push(node);
        trees.set(item.id, [...parents, this.asLocalNode(node)]);
      }
      for (const file of files) {
        prepared.push(
          this.prepareNode(
            file.id,
            this.fileAttributes(file),
            trees.get(file.parentId)!
          )
        );
      }

      const blockIds = new Map(
        items.flatMap((item, index) => {
          const content = contents[index];
          return content
            ? [
                [
                  item.source.id,
                  planBlockIds(
                    item.source.id,
                    item.id,
                    content,
                    fileIds.get(item.id)!,
                    nodeIds
                  ),
                ] as const,
              ]
            : [];
        })
      );
      const bodies = items.flatMap((item, index) => {
        const source = contents[index];
        if (!source) return [];
        const content = duplicateContent({
          workspaceId: this.workspace.workspaceId,
          sourceId: item.source.id,
          targetId: item.id,
          content: source,
          fileIds: fileIds.get(item.id)!,
          missingFiles: missing,
          nodeIds,
          blockIds,
        });
        return [{ id: item.id, content, update: this.bodyUpdate(content) }];
      });

      return {
        nodes: prepared,
        bodies,
        files,
        missingFiles,
        databases: items.flatMap((item, index) => {
          const content = contents[index];
          return content
            ? collectContentDatabases(item.source.id, content)
            : [];
        }),
      };
    } catch (error) {
      await this.discard(files);
      throw error;
    }
  }

  private async write(
    copy: Assembled,
    items: Item[],
    tree: LocalNode[]
  ): Promise<void> {
    const { database, nodes, documents, files, mutations } = this.workspace;
    // Parents are sent before what they hold: the server refuses the rest.
    const mutationIds = orderedIds(
      IdType.Mutation,
      copy.nodes.length + copy.bodies.length
    );
    const created = await database.transaction().execute(async (trx) => {
      await verifyCopy(
        this.workspace,
        trx,
        tree,
        [...items.map((i) => i.source), ...copy.files.map((f) => f.source)],
        copy.nodes[0]!
      );
      const createdNodes = [];
      for (const [index, node] of copy.nodes.entries())
        createdNodes.push(await nodes.writeNode(trx, node, mutationIds[index]));
      const createdFiles = [];
      for (const file of copy.files)
        createdFiles.push(await files.writeCopy(trx, file.id));
      const createdDocuments = [];
      for (const [index, body] of copy.bodies.entries())
        createdDocuments.push(
          await documents.writeNewDocument(
            trx,
            body.id,
            body.content,
            body.update,
            mutationIds[copy.nodes.length + index],
            BODY_FORM
          )
        );
      return { createdNodes, createdFiles, createdDocuments };
    });

    // The copy exists from here on. Nothing below may report a failure.
    copy.files.length = 0;
    for (const node of created.createdNodes) nodes.publishNodeCreated(node);
    for (const document of created.createdDocuments)
      if (document) documents.publishDocumentCreated(document);
    for (const file of created.createdFiles) {
      await files
        .publishCopy(file)
        .catch((error) => debug(`Could not announce a file copy: ${error}`));
    }
    mutations
      .scheduleSync()
      .catch((error) => debug(`Could not schedule the copy: ${error}`));
  }

  private async discard(files: FileCopy[]): Promise<void> {
    for (const file of files.splice(0)) {
      await this.workspace.files
        .discardContent(file.id, file.source.extension)
        .catch((error) => debug(`Could not discard a file copy: ${error}`));
    }
  }

  /**
   * Finds where the copy goes and what is above it. The place may come from a
   * paste, so nothing about it is taken for granted.
   */
  private async readTarget(
    source: SourceNode,
    parentId: string
  ): Promise<LocalNode[]> {
    const tree = (await this.workspace.canReadCachedNode(parentId))
      ? await fetchNodeTree(this.workspace.database, parentId)
      : [];
    const parent = tree.at(-1);
    const accepted =
      source.type === 'record'
        ? parent?.type === 'database'
        : !!parent &&
          ['space', 'page', 'folder', 'record'].includes(parent.type);
    if (!accepted) {
      throw new MutationError(
        MutationErrorCode.PageUpdateForbidden,
        'A copy cannot be made here.'
      );
    }
    return tree;
  }

  /**
   * Lists the pages and folders under the source, parents first and in the
   * order they were made. "complete" is false while the workspace is still
   * arriving on this device: a list with gaps would pass for the whole.
   */
  private async readChildren(
    root: Item
  ): Promise<{ children: Item[]; complete: boolean }> {
    const { database, account, userId, holdsEverything } = this.workspace;
    const key = `${userId}.${root.source.rootId}`;
    const [initial, live] = await Promise.all([
      account.app.metadata.get('sync.root.initial', key),
      account.app.metadata.get('sync.root', key),
    ]);
    if (!holdsEverything && initial?.value !== 'true' && live?.value !== 'true')
      return { children: [], complete: false };

    const found: { source: ChildNode; parentId: string }[] = [];
    const seen = new Set([root.source.id]);
    let level = [root.source.id];
    while (level.length > 0) {
      const next: string[] = [];
      for (const parentId of level) {
        // What is archived is not here before it is asked for.
        if ((await this.workspace.archives?.open(parentId)) === 'failed')
          return { children: [], complete: false };
        const rows = await database
          .selectFrom('nodes')
          .selectAll()
          .where('parent_id', '=', parentId)
          .where('type', 'in', ['page', 'folder'])
          .orderBy('created_at', 'asc')
          .orderBy('id', 'asc')
          .execute();
        for (const row of rows) {
          const source = mapNode(row) as ChildNode;
          if (seen.has(source.id)) continue;
          if (source.type === 'page' && source.publicationId) continue;
          if (!(await this.workspace.canReadCachedNode(source.id))) continue;
          seen.add(source.id);
          found.push({ source, parentId });
          next.push(source.id);
          if (found.length > MAX_CHILDREN)
            return { children: [], complete: true };
        }
      }
      level = next;
    }

    const ids = new Map([[root.source.id, root.id]]);
    const ordered = orderedIds(IdType.Page, found.length);
    const children = found.map(({ source, parentId }, index): Item => {
      const id =
        source.type === 'page'
          ? ordered[index]!
          : ordered[index]!.slice(0, -IdType.Page.length) + IdType.Folder;
      ids.set(source.id, id);
      return {
        id,
        source,
        attributes: {
          type: source.type,
          name: source.name,
          avatar: source.avatar ?? undefined,
          parentId: ids.get(parentId)!,
        },
      };
    });
    return { children, complete: true };
  }

  private async readSource(nodeId: string): Promise<SourceNode> {
    const node = (await this.workspace.canReadCachedNode(nodeId))
      ? await fetchNode(this.workspace.database, nodeId)
      : undefined;
    if (!node) {
      throw new MutationError(
        MutationErrorCode.NodeNotFound,
        'This page is unavailable or you no longer have access.'
      );
    }
    if (
      (node.type !== 'page' && node.type !== 'record') ||
      node.publicationId
    ) {
      throw new MutationError(
        MutationErrorCode.PageUpdateForbidden,
        'This page cannot be duplicated.'
      );
    }
    await checkSource(this.workspace, node);
    return node;
  }

  /**
   * The copy takes the attributes a reader sees and leaves the metadata. That
   * says which source a node was imported from, and the copy was not: with it,
   * a lookup by source address would find two pages.
   */
  private async rootAttributes(
    source: SourceNode,
    parentId: string
  ): Promise<{
    attributes: PageAttributes | RecordAttributes;
    skippedFields: string[];
  }> {
    const shared = {
      // Only next to the original do two equal names need telling apart.
      name: parentId === source.parentId ? copyName(source.name) : source.name,
      avatar: source.avatar ?? undefined,
      parentId,
    };
    if (source.type === 'page')
      return { attributes: { type: 'page', ...shared }, skippedFields: [] };

    let fields = source.fields;
    let skippedFields: string[] = [];
    if (parentId !== source.databaseId) {
      const from = await fetchNode(this.workspace.database, source.databaseId);
      const to = await fetchNode(this.workspace.database, parentId);
      if (from?.type !== 'database' || to?.type !== 'database') {
        throw new MutationError(
          MutationErrorCode.PageUpdateForbidden,
          'A copy cannot be made here.'
        );
      }
      const mapped = mapRecordFields(source.fields, from.fields, to.fields);
      fields = mapped.fields;
      skippedFields = mapped.skipped;
    }
    return {
      attributes: {
        type: 'record',
        ...shared,
        databaseId: parentId,
        coverFileId: source.coverFileId ?? undefined,
        fields,
      },
      skippedFields,
    };
  }

  /** Points a cover and file columns at the copies of the files they name. */
  private withFiles<T extends Item['attributes']>(
    attributes: T,
    fileIds: Map<string, string>
  ): T {
    if (attributes.type !== 'record') return attributes;
    const fields: Record<string, FieldValue> = Object.fromEntries(
      Object.entries(attributes.fields).map(([id, field]) => [
        id,
        field.type === 'string_array'
          ? {
              ...field,
              value: field.value.map((item) => fileIds.get(item) ?? item),
            }
          : field,
      ])
    );
    return {
      ...attributes,
      coverFileId: attributes.coverFileId
        ? fileIds.get(attributes.coverFileId)
        : undefined,
      fields,
    };
  }

  private prepareNode(
    id: string,
    attributes: Item['attributes'] | FileAttributes,
    tree: LocalNode[]
  ): PreparedNode {
    try {
      return this.workspace.nodes.prepareNode(id, attributes, tree);
    } catch (error) {
      debug(`Cannot create the copy ${id}: ${error}`);
      throw new MutationError(
        MutationErrorCode.PageUpdateForbidden,
        'You do not have permission to create a page here.'
      );
    }
  }

  /** The node as it will be, for checking what is to be created under it. */
  private asLocalNode(node: PreparedNode): LocalNode {
    return mapNode({
      id: node.id,
      type: node.attributes.type,
      parent_id: 'parentId' in node.attributes ? node.attributes.parentId : '',
      root_id: node.rootId,
      attributes: JSON.stringify(node.attributes),
      local_revision: '0',
      server_revision: '0',
      created_at: node.createdAt,
      created_by: this.workspace.userId,
      updated_at: null,
      updated_by: null,
      has_document: null,
    });
  }

  private fileAttributes(file: FileCopy): FileAttributes {
    const { source } = file;
    return {
      type: 'file',
      subtype: source.subtype,
      parentId: file.parentId,
      index: source.index,
      name: source.name,
      originalName: source.originalName,
      mimeType: source.mimeType,
      extension: source.extension,
      size: file.size,
      status: this.workspace.holdsEverything
        ? FileStatus.Ready
        : FileStatus.Pending,
      version: generateId(IdType.Version),
    };
  }

  /**
   * Reads the body as it stands now. The browser keeps only the bodies of
   * pages that were opened, and a kept one can be old, so the server is asked
   * whenever it can be reached. A body that cannot be confirmed is an error:
   * an empty or outdated copy would look like a whole one.
   */
  private async readBody(
    source: SourceNode | ChildNode
  ): Promise<RichTextContent | null> {
    const { database, account, workspaceId } = this.workspace;
    const state = await database
      .selectFrom('document_states')
      .selectAll()
      .where('id', '=', source.id)
      .executeTakeFirst();
    const updates = await database
      .selectFrom('document_updates')
      .select('data')
      .where('document_id', '=', source.id)
      .orderBy('id', 'asc')
      .execute();
    const held = [
      ...(state ? [state.state] : []),
      ...updates.map((update) => update.data),
    ];
    const read = (parts: Uint8Array[]): RichTextContent | null => {
      if (parts.length === 0) return null;
      const content = richTextContentSchema.safeParse(
        new YDoc(parts, source.id).getObject<unknown>()
      );
      if (!content.success) {
        throw new MutationError(
          MutationErrorCode.PageUpdateFailed,
          'The body of this page could not be read, so nothing was duplicated.'
        );
      }
      return content.data;
    };

    // The server has never seen this node, so all there is of it is here.
    if (String(source.serverRevision) === '0' || this.workspace.holdsEverything)
      return read(held);

    if (!account.server.isAvailable) {
      if (held.length > 0) return read(held);
      throw new MutationError(
        MutationErrorCode.ApiError,
        'The body of this page is not on this device. Connect to the server and try again.'
      );
    }

    const ahead = this.readPrepared(source.id)?.body;
    if (ahead?.revision === null) return read(held);
    if (ahead?.state) return read([decodeState(ahead.state), ...held]);

    const path = `v1/workspaces/${workspaceId}/bodies/${encodeURIComponent(source.id)}`;
    try {
      const snapshot = snapshotSchema.parse(
        await this.askPatiently(() =>
          account.client
            .get(`${path}/snapshot`, { retry: 0, timeout: 30_000 })
            .json<unknown>()
        )
      );
      if (snapshot.mode === 'crdt') {
        if (snapshot.revision === null) return read(held);
        if (snapshot.state) return read([decodeState(snapshot.state), ...held]);
      }
    } catch (error) {
      debug(`Could not read the body of ${source.id}: ${error}`);
    }

    // The server does not hand out a very long history in one piece. An open
    // page has read it bit by bit, and says how far it got.
    if (state) {
      try {
        const { revision } = z
          .object({ revision: z.string().nullable() })
          .parse(
            await account.client
              .get(`${path}/presence`, { retry: 0, timeout: 10_000 })
              .json<unknown>()
          );
        if (revision === null || BigInt(state.revision) >= BigInt(revision))
          return read(held);
      } catch (error) {
        debug(`Could not check the body of ${source.id}: ${error}`);
      }
    }

    throw new MutationError(
      MutationErrorCode.ApiError,
      'The latest body of this page could not be read, so nothing was duplicated. Open the page, wait for it to load and try again.'
    );
  }

  /** Asks again when the server wanted no more requests for the moment. */
  private async askPatiently<T>(ask: () => Promise<T>): Promise<T> {
    for (let count = 0; ; count++) {
      try {
        return await ask();
      } catch (error) {
        const wait = readServerWait(error);
        if (wait === null || count === WAITS_FOR_SERVER) throw error;
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
  }

  private bodyUpdate(content: RichTextContent): Uint8Array {
    const update = new YDoc().update(richTextContentSchema, content);
    if (!update) throw new Error('Invalid document state');
    if (update.byteLength > MAX_BODY_UPDATE_BYTES) {
      throw new MutationError(
        MutationErrorCode.PageUpdateFailed,
        'This page is too large to duplicate.'
      );
    }
    return update;
  }

  /**
   * Finds the files to copy: those the body shows, and for a folder or a
   * record also the ones it holds. A record's cover and gallery picture come
   * from there.
   */
  private async readFiles(
    source: SourceNode | ChildNode,
    bodyFileIds: string[]
  ) {
    const { database, nodes, account, fileAhead } = this.workspace;
    const shown = [
      ...new Set(
        source.type === 'record' && source.coverFileId
          ? [...bodyFileIds, source.coverFileId]
          : bodyFileIds
      ),
    ];
    if (shown.length > 0 && account.server.isAvailable)
      await nodes.catchUpNodes(shown);
    // A file that could not be asked for is not a file that is gone.
    const asked = await Promise.all([
      fileAhead?.fetch('parent', source.id),
      ...shown.map((id) => fileAhead?.fetch('id', id)),
    ]);
    if (asked.includes('failed'))
      throw new MutationError(
        MutationErrorCode.ApiError,
        'The files of this page are not on this device. Connect to the server and try again.'
      );

    const rows = await database
      .selectFrom('nodes')
      .selectAll()
      .where('type', '=', 'file')
      .where('parent_id', '=', source.id)
      .execute();
    // A body can also show a file that lives somewhere else.
    const held = new Set(rows.map((row) => row.id));
    const others = shown.filter((id) => !held.has(id));
    for (let index = 0; index < others.length; index += 500) {
      rows.push(
        ...(await database
          .selectFrom('nodes')
          .selectAll()
          .where('type', '=', 'file')
          .where('id', 'in', others.slice(index, index + 500))
          .execute())
      );
    }

    const wanted = new Set(shown);
    // Without an order of its own a file is placed by its age, so the copies
    // are made in that order.
    const sources = rows
      .map((row) => mapNode(row) as LocalFileNode)
      .filter((file) => source.type !== 'page' || wanted.has(file.id))
      .sort(
        (a, b) =>
          compareString(a.createdAt, b.createdAt) || compareString(a.id, b.id)
      );

    for (const file of sources)
      await checkAttachment(this.workspace, file, source);
    const known = new Set(sources.map((file) => file.id));
    const missing = new Map(
      shown
        .filter((id) => !known.has(id))
        .map((id) => [id, 'Unavailable file'] as const)
    );
    return { sources, missing };
  }

  private async copyFiles(
    sources: { parentId: string; source: LocalFileNode }[],
    spaceId: string,
    copies: FileCopy[],
    missing: Map<string, string>,
    missingFiles: string[]
  ): Promise<void> {
    const fileIds = orderedIds(IdType.File, sources.length);
    const leaveOut = (source: LocalFileNode) => {
      missing.set(source.id, source.name);
      missingFiles.push(source.name);
    };
    const { files, maxFileSize } = this.workspace;
    let next = 0;
    let failure: unknown;
    const work = async () => {
      while (next < sources.length && !failure) {
        const index = next++;
        const { source, parentId } = sources[index]!;
        if (maxFileSize && BigInt(source.size) > BigInt(maxFileSize)) {
          leaveOut(source);
          continue;
        }
        // Listed before the bytes arrive, so a failure cleans it up as well.
        const copy: FileCopy = {
          id: fileIds[index]!,
          parentId,
          source,
          size: 0,
        };
        copies.push(copy);
        try {
          const size = await files.copyContent(
            source,
            copy.id,
            source.rootId !== spaceId
          );
          if (size !== null) {
            copy.size = size;
            continue;
          }
          copies.splice(copies.indexOf(copy), 1);
          leaveOut(source);
          await files.discardContent(copy.id, source.extension);
        } catch (error) {
          failure ??= error;
        }
      }
    };
    await Promise.all(Array.from({ length: PARALLEL_FILES }, work));

    if (failure instanceof MutationError) throw failure;
    if (failure) {
      debug(`Could not copy the attachments: ${failure}`);
      throw new MutationError(
        MutationErrorCode.FileCreateFailed,
        'The attachments could not be copied, so nothing was duplicated. Check the connection and the free space on this device.'
      );
    }
  }

  /** Whether any of these lives under the node, and so is deleted with it. */
  private async holdsAny(nodeId: string, ids: string[]): Promise<boolean> {
    for (const id of new Set(ids)) {
      const tree = await fetchNodeTree(this.workspace.database, id);
      if (tree.some((node) => node.id === nodeId)) return true;
    }
    return false;
  }

  /** A database the body shows is not skipped: the copy shows it as well. */
  private async countSkippedChildren(
    items: Item[],
    shownDatabases: string[]
  ): Promise<number> {
    const copied = new Set(items.map((item) => item.source.id));
    const children = await this.workspace.database
      .selectFrom('nodes')
      .select('id')
      .where('parent_id', 'in', [...copied])
      .where('type', 'in', ['page', 'folder', 'database'])
      .execute();
    const shown = new Set(shownDatabases);
    return children.filter(
      (child) => !shown.has(child.id) && !copied.has(child.id)
    ).length;
  }
}
