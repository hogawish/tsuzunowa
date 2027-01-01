import { sql } from 'kysely';

import { eventBus } from '@colanode/client/lib/event-bus';
import { mapNode } from '@colanode/client/lib/mappers';
import { fetchNodeTree } from '@colanode/client/lib/utils';
import type { FileAheadFetchMutationOutput } from '@colanode/client/mutations/nodes/file-ahead-fetch';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import { UploadStatus } from '@colanode/client/types/files';
import { createDebugger, type SyncNodeArchiveData } from '@colanode/core';

const debug = createDebugger('desktop:service:archive');

/** Holds one entry for each archived item, for the screens to read. */
export const archiveNamespace = (userId: string) => `archive.${userId}`;

export type ArchiveEntry = { rootId: string; at: string; by: string };

const NODES_PER_STEP = 200;
const MAX_DEPTH = 500;

/**
 * Keeps what is archived out of the browser. The archived item itself stays, so
 * that it can be named; what it holds is removed, and read again from the
 * server while someone looks at it.
 */
export class ArchiveService {
  // The archived item, and the space it is in.
  private readonly archived = new Map<string, string>();

  private readonly opening = new Map<
    string,
    Promise<FileAheadFetchMutationOutput['status']>
  >();

  constructor(private readonly workspace: WorkspaceService) {}

  public get isSupported() {
    return (
      !this.workspace.readOnDemand &&
      this.workspace.account.server.server.attributes.archives === true
    );
  }

  /**
   * Only the web app reads the text of a page when it is opened. The others
   * keep all they have, and only learn that it is archived.
   */
  public get leavesOutContents() {
    return this.isSupported && this.workspace.syncOpenDocuments;
  }

  public get ids() {
    return [...this.archived.keys()];
  }

  public hasAny(rootId?: string) {
    if (rootId === undefined) return this.archived.size > 0;
    return [...this.archived.values()].includes(rootId);
  }

  public async init() {
    const { app } = this.workspace.account;
    const rows = await app.database
      .selectFrom('metadata')
      .select(['key', 'value'])
      .where('namespace', '=', this.namespace)
      .execute();
    for (const { key, value } of rows)
      this.archived.set(key, (JSON.parse(value) as ArchiveEntry).rootId);
  }

  /**
   * Removes what was looked at, or was waiting to be sent, when the app last
   * closed. Only once the server has said what is archived now: something may
   * have been restored since, and what it holds is not sent a second time.
   */
  public async removeLeftContents(rootId: string) {
    for (const [id, root] of [...this.archived])
      if (root === rootId && this.archived.has(id)) await this.tryRemove(id);
  }

  public async syncServerArchive(data: SyncNodeArchiveData) {
    const { metadata } = this.workspace.account.app;
    if (data.archivedAt === null) {
      this.archived.delete(data.nodeId);
      await metadata.delete(this.namespace, data.nodeId);
      return;
    }
    this.archived.set(data.nodeId, data.rootId);
    // Before the screens learn of it, or they would ask for what then goes.
    await this.tryRemove(data.nodeId);
    const entry: ArchiveEntry = {
      rootId: data.rootId,
      at: data.archivedAt,
      by: data.archivedBy,
    };
    await metadata.set(this.namespace, data.nodeId, entry);
  }

  /** What was deleted is no longer archived. */
  public noteDeleted(nodeId: string) {
    if (!this.archived.delete(nodeId)) return;
    this.workspace.account.app.metadata
      .delete(this.namespace, nodeId)
      .catch((error) => debug(`Could not forget ${nodeId}: ${error}`));
  }

  /** The reader lost a space. */
  public async forget(rootId: string) {
    for (const [id, root] of [...this.archived]) {
      if (root !== rootId) continue;
      this.archived.delete(id);
      await this.workspace.account.app.metadata.delete(this.namespace, id);
    }
  }

  /** Reads what something archived holds, while it is open. */
  public async open(
    nodeId: string
  ): Promise<FileAheadFetchMutationOutput['status']> {
    if (!this.leavesOutContents || !this.hasAny()) return 'skipped';
    const tree = await fetchNodeTree(this.workspace.database, nodeId);
    if (!tree.some((node) => this.archived.has(node.id))) return 'skipped';
    const existing = this.opening.get(nodeId);
    if (existing) return existing;
    const answer = this.workspace.fileAhead
      .fetchChildren(nodeId)
      .finally(() => this.opening.delete(nodeId));
    this.opening.set(nodeId, answer);
    return answer;
  }

  private get namespace() {
    return archiveNamespace(this.workspace.userId);
  }

  private async tryRemove(nodeId: string) {
    if (!this.leavesOutContents) return;
    try {
      await this.removeContents(nodeId);
    } catch (error) {
      // Nothing is lost by keeping it. It is tried again at the next start.
      debug(`Could not remove what ${nodeId} holds: ${error}`);
    }
  }

  private async removeContents(nodeId: string) {
    const { database } = this.workspace;
    // The deepest first, to know what has to stay before what is above it.
    const { rows } = await sql<{ id: string; parentId: string }>`
      with recursive held(id, parent_id, depth) as (
        select id, parent_id, 1 from nodes where parent_id = ${nodeId}
        union
        select nodes.id, nodes.parent_id, held.depth + 1
        from nodes join held on nodes.parent_id = held.id
        where held.depth < ${MAX_DEPTH}
      )
      select id, parent_id as "parentId" from held order by depth desc
    `.execute(database);
    const ids = rows.map((row) => row.id);
    const parents = new Map(rows.map((row) => [row.id, row.parentId]));
    const kept = new Set<string>();
    // Do not take a page away from under someone. It goes at the next start.
    if (ids.length === 0 || this.workspace.synchronizer.isAnyOpen(ids)) return;
    for (let start = 0; start < ids.length; start += NODES_PER_STEP)
      await this.removeNodes(
        ids.slice(start, start + NODES_PER_STEP),
        parents,
        kept,
        this.archived.get(nodeId)
      );
  }

  private async removeNodes(
    ids: string[],
    parents: Map<string, string>,
    kept: Set<string>,
    rootId?: string
  ) {
    const removed = await this.workspace.database
      .transaction()
      .execute(async (trx) => {
        // What was written here and has not reached the server stays. Only the
        // queue tells: what the server has taken is not sent back to be
        // confirmed from inside an archive.
        const written = sql<string>`coalesce(
          json_extract(data, '$.documentId'),
          json_extract(data, '$.nodeId')
        )`;
        const [edits, uploads, files] = [
          await trx
            .selectFrom('mutations')
            .select(written.as('id'))
            .where('type', 'in', [
              'node.create',
              'node.update',
              'node.edit',
              'document.update',
            ])
            .where(written, 'in', ids)
            .execute(),
          await trx
            .selectFrom('uploads')
            .select('file_id as id')
            .where('file_id', 'in', ids)
            .where('status', '!=', UploadStatus.Completed)
            .execute(),
          // Also a file whose upload is no longer listed.
          await this.workspace.files.fetchUnsent(ids, trx),
        ];
        const unsent = new Set([
          ...[...edits, ...uploads, ...files].map((row) => row.id),
          // An edit that could not be stored yet needs the text it was made in.
          ...this.workspace.documents.unstoredEdits,
        ]);
        // So does what is above it. Without that nothing would tell that it is
        // in an archive, and it would not be found once it has been sent.
        for (const id of ids) {
          if (!unsent.has(id)) continue;
          for (
            let above: string | undefined = id;
            above && parents.has(above) && !kept.has(above);
            above = parents.get(above)
          )
            kept.add(above);
        }
        const gone = ids.filter((id) => !kept.has(id));
        if (gone.length === 0) return [];
        // Reactions, read marks and activity stay. They have streams of their
        // own, which do not send them again when this is restored.
        for (const table of [
          'node_states',
          'documents',
          'document_states',
        ] as const)
          await trx.deleteFrom(table).where('id', 'in', gone).execute();
        for (const table of ['node_updates', 'node_references'] as const)
          await trx.deleteFrom(table).where('node_id', 'in', gone).execute();
        await trx
          .deleteFrom('document_updates')
          .where('document_id', 'in', gone)
          .execute();
        // This says that all files of a page are here.
        await trx
          .deleteFrom('cursors')
          .where(
            'key',
            'in',
            gone.map((id) => `${rootId}.files.${id}`)
          )
          .execute();
        return trx
          .deleteFrom('nodes')
          .where('id', 'in', gone)
          .returningAll()
          .execute();
      });
    for (const node of removed) {
      await this.workspace.nodeCounters.checkCountersForDeletedNode(node);
      eventBus.publish({
        type: 'node.deleted',
        workspace: {
          workspaceId: this.workspace.workspaceId,
          userId: this.workspace.userId,
          accountId: this.workspace.accountId,
        },
        node: mapNode(node),
      });
    }
  }
}
