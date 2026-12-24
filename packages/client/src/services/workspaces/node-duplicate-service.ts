import { z } from 'zod/v4';

import {
  collectContentDatabases,
  collectContentFiles,
  duplicateContent,
} from '@colanode/client/lib/duplicate-content';
import { mapNode } from '@colanode/client/lib/mappers';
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
  LocalNode,
  LocalPageNode,
  LocalRecordNode,
} from '@colanode/client/types/nodes';
import {
  compareString,
  createDebugger,
  FileAttributes,
  FileStatus,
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

type SourceNode = LocalPageNode | LocalRecordNode;

type FileCopy = {
  id: string;
  source: LocalFileNode;
  size: number;
};

const snapshotSchema = z.object({
  mode: z.enum(['crdt', 'shared']),
  revision: z.string().nullable(),
  state: z.string().nullable(),
});

/** Ids that sort in the order they are handed out. */
const orderedIds = (type: IdType, count: number): string[] =>
  Array.from({ length: count }, () => generateId(type)).sort(compareString);

const copyName = (name: string) => `${name.trim() || 'Untitled'} (copy)`;

/**
 * Copies a page or a record next to the original.
 *
 * Everything that can fail for a reason outside this device, such as reading
 * the latest body or fetching an attachment, happens before anything is
 * written. The copy is then written in one transaction, so there is either a
 * whole copy or none.
 */
export class NodeDuplicateService {
  private readonly workspace: WorkspaceService;
  private readonly running = new Map<string, Promise<NodeDuplicateReport>>();
  private readonly answers = new Map<string, Promise<NodeDuplicateReport>>();

  constructor(workspace: WorkspaceService) {
    this.workspace = workspace;
  }

  public async duplicate(
    nodeId: string,
    duplicateId: string,
    answerWithin = ANSWER_WITHIN
  ): Promise<NodeDuplicateMutationOutput> {
    let answer = this.answers.get(duplicateId);
    if (!answer) {
      // A second request for the same source while the first is at work gets
      // the same copy, not another one.
      answer = this.running.get(nodeId) ?? this.start(nodeId, duplicateId);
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

  private start(
    nodeId: string,
    duplicateId: string
  ): Promise<NodeDuplicateReport> {
    const work = this.copy(nodeId, duplicateId).finally(() => {
      this.running.delete(nodeId);
    });
    // The tab that asked may be gone by the time this fails.
    work.catch((error) => debug(`Could not duplicate ${nodeId}: ${error}`));
    this.running.set(nodeId, work);
    return work;
  }

  private async copy(
    nodeId: string,
    duplicateId: string
  ): Promise<NodeDuplicateReport> {
    const { database, nodes, documents, files, mutations } = this.workspace;

    // Another tab may have taken over between two questions about one copy.
    if (await fetchNode(database, duplicateId)) {
      return {
        nodeId: duplicateId,
        missingFiles: [],
        skippedChildren: 0,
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
    const tree = await fetchNodeTree(database, source.parentId);
    this.prepareCopy(source, duplicateId, tree);

    if (this.workspace.account.server.isAvailable) {
      await nodes.catchUpNodes([nodeId]);
      source = await this.readSource(nodeId);
    }

    const content = await this.readBody(source);
    const found = content
      ? collectContentFiles(nodeId, content)
      : { fileIds: [], unfinishedUploads: 0 };
    const { sources, missing } = await this.readFiles(source, found.fileIds);
    const databases = content ? collectContentDatabases(nodeId, content) : [];
    const skippedChildren = await this.countSkippedChildren(nodeId, databases);
    const databasesInSource = await this.holdsAny(nodeId, databases);

    const copies: FileCopy[] = [];
    const fileIds = orderedIds(IdType.File, sources.length);
    try {
      await this.copyFiles(sources, fileIds, copies, missing);

      const idBySource = new Map(
        copies.map((file) => [file.source.id, file.id])
      );
      const page = this.prepareCopy(source, duplicateId, tree, idBySource);
      const pageNode = mapNode({
        id: page.id,
        type: source.type,
        parent_id: source.parentId,
        root_id: page.rootId,
        attributes: JSON.stringify(page.attributes),
        local_revision: '0',
        server_revision: '0',
        created_at: page.createdAt,
        created_by: this.workspace.userId,
        updated_at: null,
        updated_by: null,
        has_document: null,
      });
      const fileNodes = copies
        .sort((a, b) => compareString(a.id, b.id))
        .map((file) =>
          nodes.prepareNode(file.id, this.fileAttributes(file, duplicateId), [
            ...tree,
            pageNode,
          ])
        );
      const body = content
        ? this.prepareBody(source.id, duplicateId, content, idBySource, missing)
        : null;

      // Parents are sent before what they hold: the server refuses the rest.
      const mutationIds = orderedIds(IdType.Mutation, fileNodes.length + 2);
      const created = await database.transaction().execute(async (trx) => {
        await verifyCopy(
          this.workspace,
          trx,
          tree,
          [source, ...copies.map((f) => f.source)],
          page
        );
        const createdNodes = [];
        for (const [index, node] of [page, ...fileNodes].entries())
          createdNodes.push(
            await nodes.writeNode(trx, node, mutationIds[index])
          );
        const createdFiles = [];
        for (const file of copies)
          createdFiles.push(await files.writeCopy(trx, file.id));
        const createdDocument = body
          ? await documents.writeNewDocument(
              trx,
              duplicateId,
              body.content,
              body.update,
              mutationIds.at(-1)
            )
          : null;
        return { createdNodes, createdFiles, createdDocument };
      });

      // The copy exists from here on. Nothing below may report a failure.
      copies.length = 0;
      for (const node of created.createdNodes) nodes.publishNodeCreated(node);
      if (created.createdDocument)
        documents.publishDocumentCreated(created.createdDocument);
      for (const file of created.createdFiles) {
        await files
          .publishCopy(file)
          .catch((error) => debug(`Could not announce a file copy: ${error}`));
      }
      mutations
        .scheduleSync()
        .catch((error) => debug(`Could not schedule the copy: ${error}`));

      return {
        nodeId: duplicateId,
        missingFiles: [
          ...missing.values(),
          ...Array.from(
            { length: found.unfinishedUploads },
            () => 'Unfinished upload'
          ),
        ],
        skippedChildren,
        sharesDatabases: databases.length > 0,
        databasesInSource,
      };
    } finally {
      for (const file of copies) {
        await files
          .discardContent(file.id, file.source.extension)
          .catch((error) => debug(`Could not discard a file copy: ${error}`));
      }
    }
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
  private prepareCopy(
    source: SourceNode,
    duplicateId: string,
    tree: LocalNode[],
    fileIds = new Map<string, string>()
  ): PreparedNode {
    const shared = {
      name: copyName(source.name),
      avatar: source.avatar ?? undefined,
      parentId: source.parentId,
    };
    const attributes: PageAttributes | RecordAttributes =
      source.type === 'page'
        ? { type: 'page', ...shared }
        : {
            type: 'record',
            ...shared,
            databaseId: source.databaseId,
            coverFileId: source.coverFileId
              ? fileIds.get(source.coverFileId)
              : undefined,
            fields: Object.fromEntries(
              Object.entries(source.fields).map(([id, field]) => [
                id,
                field.type === 'string_array'
                  ? {
                      ...field,
                      value: field.value.map(
                        (item) => fileIds.get(item) ?? item
                      ),
                    }
                  : field,
              ])
            ),
          };

    try {
      return this.workspace.nodes.prepareNode(duplicateId, attributes, tree);
    } catch (error) {
      debug(`Cannot create a copy of ${source.id}: ${error}`);
      throw new MutationError(
        MutationErrorCode.PageUpdateForbidden,
        'You do not have permission to create a page here.'
      );
    }
  }

  private fileAttributes(file: FileCopy, parentId: string): FileAttributes {
    const { source } = file;
    return {
      type: 'file',
      subtype: source.subtype,
      parentId,
      index: source.index,
      name: source.name,
      originalName: source.originalName,
      mimeType: source.mimeType,
      extension: source.extension,
      size: file.size,
      status: FileStatus.Pending,
      version: generateId(IdType.Version),
    };
  }

  /**
   * Reads the body as it stands now. The browser keeps only the bodies of
   * pages that were opened, and a kept one can be old, so the server is asked
   * whenever it can be reached. A body that cannot be confirmed is an error:
   * an empty or outdated copy would look like a whole one.
   */
  private async readBody(source: SourceNode): Promise<RichTextContent | null> {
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
        new YDoc(parts).getObject<unknown>()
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
    if (String(source.serverRevision) === '0') return read(held);

    if (!account.server.isAvailable) {
      if (held.length > 0) return read(held);
      throw new MutationError(
        MutationErrorCode.ApiError,
        'The body of this page is not on this device. Connect to the server and try again.'
      );
    }

    const path = `v1/workspaces/${workspaceId}/bodies/${encodeURIComponent(source.id)}`;
    try {
      const snapshot = snapshotSchema.parse(
        await account.client
          .get(`${path}/snapshot`, { retry: 0, timeout: 30_000 })
          .json<unknown>()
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

  private prepareBody(
    sourceId: string,
    targetId: string,
    source: RichTextContent,
    fileIds: Map<string, string>,
    missingFiles: Map<string, string>
  ) {
    const content = duplicateContent({
      workspaceId: this.workspace.workspaceId,
      sourceId,
      targetId,
      content: source,
      fileIds,
      missingFiles,
    });
    const update = new YDoc().update(richTextContentSchema, content);
    if (!update) throw new Error('Invalid document state');
    if (update.byteLength > MAX_BODY_UPDATE_BYTES) {
      throw new MutationError(
        MutationErrorCode.PageUpdateFailed,
        'This page is too large to duplicate.'
      );
    }
    return { content, update };
  }

  /**
   * Finds the files to copy: those the body shows, and for a record also the
   * ones it holds, because its cover and gallery picture come from there.
   */
  private async readFiles(source: SourceNode, bodyFileIds: string[]) {
    const { database, nodes, account } = this.workspace;
    const shown = [
      ...new Set(
        source.type === 'record' && source.coverFileId
          ? [...bodyFileIds, source.coverFileId]
          : bodyFileIds
      ),
    ];
    if (shown.length > 0 && account.server.isAvailable)
      await nodes.catchUpNodes(shown);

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
      .filter((file) => source.type === 'record' || wanted.has(file.id))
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
    sources: LocalFileNode[],
    fileIds: string[],
    copies: FileCopy[],
    missing: Map<string, string>
  ): Promise<void> {
    const { files, maxFileSize } = this.workspace;
    let next = 0;
    let failure: unknown;
    const work = async () => {
      while (next < sources.length && !failure) {
        const index = next++;
        const source = sources[index]!;
        if (maxFileSize && BigInt(source.size) > BigInt(maxFileSize)) {
          missing.set(source.id, source.name);
          continue;
        }
        // Listed before the bytes arrive, so a failure cleans it up as well.
        const copy: FileCopy = { id: fileIds[index]!, source, size: 0 };
        copies.push(copy);
        try {
          const size = await files.copyContent(source, copy.id);
          if (size !== null) {
            copy.size = size;
            continue;
          }
          copies.splice(copies.indexOf(copy), 1);
          missing.set(source.id, source.name);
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
    nodeId: string,
    shownDatabases: string[]
  ): Promise<number> {
    const children = await this.workspace.database
      .selectFrom('nodes')
      .select('id')
      .where('parent_id', '=', nodeId)
      .where('type', 'in', ['page', 'folder', 'database'])
      .execute();
    const shown = new Set(shownDatabases);
    return children.filter((child) => !shown.has(child.id)).length;
  }
}
