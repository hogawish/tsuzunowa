import { Kysely, sql, Transaction } from 'kysely';
import ms from 'ms';

import { SelectNode } from '@colanode/client/databases/workspace';
import { eventBus } from '@colanode/client/lib/event-bus';
import { mapNode } from '@colanode/client/lib/mappers';
import {
  nextLibraryRevision,
  settleDocument,
  settleNode,
  Transact,
} from '@colanode/client/services/libraries/library-authority';
import { LibraryDatabaseSchema } from '@colanode/client/services/libraries/library-database';
import { LibraryFileService } from '@colanode/client/services/libraries/library-file-service';
import { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import {
  createDebugger,
  DocumentContent,
  extractBlocksMentions,
  extractDocumentText,
  getNodeModel,
  NodeAttributes,
  RichTextContent,
  richTextContentSchema,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';

const debug = createDebugger('desktop:service:library-trash');

type Block = RichTextContent['blocks'][string];

export const TRASH_KEPT_FOR = ms('30 days');

export type LibraryTrashItem = {
  id: string;
  name: string | null;
  type: string;
  /** How many nodes went with it, itself included. */
  count: number;
  deletedAt: string;
  /** When it is removed for good. */
  expiresAt: string;
};

export type RestoreTrashResult = 'restored' | 'not_found' | 'parent_missing';

/**
 * What was deleted from a library, kept whole for a while. No server holds
 * another copy, so a deletion moves the rows here, with everything below
 * them, and the attachments stay where they are until the trash lets go.
 */
export class LibraryTrash {
  private readonly workspace: WorkspaceService;
  private readonly files: LibraryFileService;
  private readonly database: Kysely<LibraryDatabaseSchema>;

  constructor(
    workspace: WorkspaceService,
    files: LibraryFileService,
    database: Kysely<LibraryDatabaseSchema>
  ) {
    this.workspace = workspace;
    this.files = files;
    this.database = database;
  }

  /** Moves a node and everything below it to the trash. */
  public async add(nodeId: string): Promise<boolean> {
    const removed = await this.database.transaction().execute(async (trx) => {
      const { rows: tree } = await sql<{ id: string; depth: number }>`
        with recursive tree (id, depth) as (
          select id, 0 from nodes where id = ${nodeId}
          union
          select n.id, tree.depth + 1
            from nodes n join tree on n.parent_id = tree.id
        )
        select id, depth from tree order by depth, id
      `.execute(trx);
      if (tree.length === 0) return null;

      await this.settleTree(trx, nodeId);
      const root = await trx
        .selectFrom('nodes')
        .selectAll()
        .where('id', '=', nodeId)
        .executeTakeFirstOrThrow();
      const block = await this.readParentBlock(trx, root);

      await trx
        .insertInto('library_trash')
        .values({
          id: nodeId,
          name: readName(root),
          type: root.type,
          parent_id: root.parent_id,
          parent_block: block ? JSON.stringify(block) : null,
          deleted_at: new Date().toISOString(),
        })
        .execute();
      await sql`
        with recursive tree (id, depth) as (
          select id, 0 from nodes where id = ${nodeId}
          union
          select n.id, tree.depth + 1
            from nodes n join tree on n.parent_id = tree.id
        )
        insert into library_trash_nodes
          select n.id, ${nodeId}, tree.depth, n.root_id, n.attributes,
              n.local_revision, n.server_revision, n.created_at, n.created_by,
              n.updated_at, n.updated_by, n.has_document, s.state, s.revision
            from tree
            join nodes n on n.id = tree.id
            left join node_states s on s.id = n.id
      `.execute(trx);
      await sql`
        insert or replace into library_trash_documents
          select d.id, d.content, d.local_revision, d.server_revision,
              d.created_at, d.created_by, d.updated_at, d.updated_by,
              d.last_opened_at, s.state, s.revision
            from documents d
            left join document_states s on s.id = d.id
            where d.id in (
              select id from library_trash_nodes where trash_id = ${nodeId}
            )
      `.execute(trx);

      const inTrash = trx
        .selectFrom('library_trash_nodes')
        .select('id')
        .where('trash_id', '=', nodeId);
      await trx.deleteFrom('node_states').where('id', 'in', inTrash).execute();
      await trx.deleteFrom('node_texts').where('id', 'in', inTrash).execute();
      await trx
        .deleteFrom('node_references')
        .where('node_id', 'in', inTrash)
        .execute();
      await trx.deleteFrom('documents').where('id', 'in', inTrash).execute();
      await trx
        .deleteFrom('document_states')
        .where('id', 'in', inTrash)
        .execute();
      await trx
        .deleteFrom('document_texts')
        .where('id', 'in', inTrash)
        .execute();
      const nodes = await trx
        .deleteFrom('nodes')
        .where('id', 'in', inTrash)
        .returningAll()
        .execute();
      await nextLibraryRevision(asWorkspace(trx));
      return { root, block, nodes };
    });
    if (!removed) return false;

    const { workspaceId, userId, accountId } = this.workspace;
    for (const node of removed.nodes) {
      eventBus.publish({
        type: 'node.deleted',
        workspace: { workspaceId, userId, accountId },
        node: mapNode(node),
      });
    }
    if (removed.block) {
      await this.changeParent(removed.root.parent_id!, ({ blocks }) => {
        delete blocks[nodeId];
      });
    }
    return true;
  }

  public async list(): Promise<LibraryTrashItem[]> {
    const rows = await this.database
      .selectFrom('library_trash as trash')
      .select(['trash.id', 'trash.name', 'trash.type', 'trash.deleted_at'])
      .select((eb) =>
        eb
          .selectFrom('library_trash_nodes as node')
          .select((inner) => inner.fn.countAll<number>().as('count'))
          .whereRef('node.trash_id', '=', 'trash.id')
          .as('count')
      )
      .orderBy('trash.deleted_at', 'desc')
      .execute();
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      type: row.type,
      count: Number(row.count),
      deletedAt: row.deleted_at,
      expiresAt: new Date(
        new Date(row.deleted_at).getTime() + TRASH_KEPT_FOR
      ).toISOString(),
    }));
  }

  /** Puts a deleted node back where it was, with everything below it. */
  public async restore(id: string): Promise<RestoreTrashResult> {
    const restored = await this.database.transaction().execute(async (trx) => {
      const item = await trx
        .selectFrom('library_trash')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!item) return 'not_found' as const;
      if (item.parent_id) {
        const parent = await trx
          .selectFrom('nodes')
          .select('id')
          .where('id', '=', item.parent_id)
          .executeTakeFirst();
        if (!parent) return 'parent_missing' as const;
      }

      await sql`
        insert into nodes (id, root_id, attributes, local_revision,
            server_revision, created_at, created_by, updated_at, updated_by,
            has_document)
          select id, root_id, attributes, local_revision, server_revision,
              created_at, created_by, updated_at, updated_by, has_document
            from library_trash_nodes where trash_id = ${id}
      `.execute(trx);
      await sql`
        insert into node_states (id, state, revision)
          select id, state, state_revision from library_trash_nodes
            where trash_id = ${id} and state is not null
      `.execute(trx);
      await sql`
        insert or replace into documents (id, content, local_revision,
            server_revision, created_at, created_by, updated_at, updated_by,
            last_opened_at)
          select d.id, d.content, d.local_revision, d.server_revision,
              d.created_at, d.created_by, d.updated_at, d.updated_by,
              d.last_opened_at
            from library_trash_documents d
            join library_trash_nodes n on n.id = d.id
            where n.trash_id = ${id}
      `.execute(trx);
      await sql`
        insert or replace into document_states (id, state, revision)
          select d.id, d.state, d.state_revision
            from library_trash_documents d
            join library_trash_nodes n on n.id = d.id
            where n.trash_id = ${id} and d.state is not null
      `.execute(trx);

      const nodes = await trx
        .selectFrom('nodes')
        .innerJoin('library_trash_nodes as trash', 'trash.id', 'nodes.id')
        .selectAll('nodes')
        .where('trash.trash_id', '=', id)
        .orderBy('trash.depth')
        .orderBy('nodes.id')
        .execute();
      await this.index(trx, nodes);
      await this.forget(trx, [id]);
      await nextLibraryRevision(asWorkspace(trx));
      return { item, nodes };
    });
    if (typeof restored === 'string') return restored;

    const { workspaceId, userId, accountId } = this.workspace;
    for (const node of restored.nodes) {
      eventBus.publish({
        type: 'node.created',
        workspace: { workspaceId, userId, accountId },
        node: mapNode(node),
      });
    }
    const { parent_id, parent_block } = restored.item;
    if (parent_id && parent_block) {
      const block = JSON.parse(parent_block) as Block;
      await this.changeParent(parent_id, ({ blocks }) => {
        // What the block was inside may have been removed since.
        const inside = block.parentId === parent_id || blocks[block.parentId];
        blocks[block.id] = inside ? block : { ...block, parentId: parent_id };
      });
    }
    return 'restored';
  }

  /** Removes one item for good. */
  public delete(id: string): Promise<number> {
    return this.remove([id]);
  }

  public async empty(): Promise<number> {
    const rows = await this.database
      .selectFrom('library_trash')
      .select('id')
      .execute();
    return this.remove(rows.map(({ id }) => id));
  }

  /** Removes what has been here longer than the trash keeps things. */
  public async removeExpired(now = Date.now()): Promise<number> {
    const rows = await this.database
      .selectFrom('library_trash')
      .select('id')
      .where('deleted_at', '<', new Date(now - TRASH_KEPT_FOR).toISOString())
      .execute();
    return this.remove(rows.map(({ id }) => id));
  }

  private async remove(ids: string[]): Promise<number> {
    let removed = 0;
    for (const id of ids) {
      const files = await this.database.transaction().execute(async (trx) => {
        const item = await trx
          .selectFrom('library_trash')
          .select('id')
          .where('id', '=', id)
          .executeTakeFirst();
        if (!item) return null;

        const inTrash = trx
          .selectFrom('library_trash_nodes')
          .select('id')
          .where('trash_id', '=', id);
        await trx
          .deleteFrom('node_interactions')
          .where('node_id', 'in', inTrash)
          .execute();
        await trx
          .deleteFrom('node_reactions')
          .where('node_id', 'in', inTrash)
          .execute();
        const files = await trx
          .deleteFrom('local_files')
          .where('id', 'in', inTrash)
          .returningAll()
          .execute();
        await this.forget(trx, [id]);
        await nextLibraryRevision(asWorkspace(trx));
        return files;
      });
      if (!files) continue;
      removed += 1;
      // The rows are gone by now. A file that is left over takes up space, and
      // that is better than a row whose file is missing.
      await this.files.deleteStored(files);
    }
    return removed;
  }

  private async forget(
    trx: Transaction<LibraryDatabaseSchema>,
    ids: string[]
  ): Promise<void> {
    await trx
      .deleteFrom('library_trash_documents')
      .where('id', 'in', (eb) =>
        eb
          .selectFrom('library_trash_nodes')
          .select('id')
          .where('trash_id', 'in', ids)
      )
      .execute();
    await trx
      .deleteFrom('library_trash_nodes')
      .where('trash_id', 'in', ids)
      .execute();
    await trx.deleteFrom('library_trash').where('id', 'in', ids).execute();
  }

  /** Nothing may be waiting for a node that is about to leave. */
  private async settleTree(
    trx: Transaction<LibraryDatabaseSchema>,
    nodeId: string
  ): Promise<void> {
    const waiting = async (table: 'node_updates' | 'document_updates') => {
      const column = table === 'node_updates' ? 'node_id' : 'document_id';
      const { rows } = await sql<{ id: string }>`
        with recursive tree (id) as (
          select ${nodeId}
          union
          select n.id from nodes n join tree on n.parent_id = tree.id
        )
        select distinct ${sql.ref(column)} as id from ${sql.table(table)}
          where ${sql.ref(column)} in (select id from tree)
      `.execute(trx);
      return rows.map(({ id }) => id);
    };
    // The queue still names these changes. It finds nothing to do for them.
    for (const id of await waiting('node_updates'))
      await settleNode(asWorkspace(trx), id);
    for (const id of await waiting('document_updates'))
      await settleDocument(asWorkspace(trx), id);
  }

  private async readParentBlock(
    trx: Transaction<LibraryDatabaseSchema>,
    node: SelectNode
  ): Promise<Block | null> {
    if (!node.parent_id) return null;
    const parent = await trx
      .selectFrom('documents')
      .select('content')
      .where('id', '=', node.parent_id)
      .executeTakeFirst();
    if (!parent) return null;
    const content = JSON.parse(parent.content) as RichTextContent;
    return content.blocks?.[node.id] ?? null;
  }

  /** Edits the body around a node, the way a person would. */
  private async changeParent(
    parentId: string,
    change: (content: RichTextContent) => void
  ): Promise<void> {
    try {
      const state = await this.database
        .selectFrom('document_states')
        .select('state')
        .where('id', '=', parentId)
        .executeTakeFirst();
      const updates = await this.database
        .selectFrom('document_updates')
        .select('data')
        .where('document_id', '=', parentId)
        .orderBy('id', 'asc')
        .execute();
      const ydoc = new YDoc([
        ...(state ? [state.state] : []),
        ...updates.map(({ data }) => data),
      ]);
      const content = structuredClone(ydoc.getObject<RichTextContent>());
      if (!content.blocks) return;
      change(content);
      const update = ydoc.update(richTextContentSchema, content);
      if (update)
        await this.workspace.documents.updateDocument(parentId, update);
    } catch (error) {
      // The node itself is where it belongs. Only the line that shows it in
      // the body of the page could not be changed.
      debug(`Could not change the body of ${parentId}: ${error}`);
    }
  }

  /** Writes what search and mentions read, which the trash does not keep. */
  private async index(
    trx: Transaction<LibraryDatabaseSchema>,
    nodes: SelectNode[]
  ): Promise<void> {
    for (const node of nodes) {
      const attributes = JSON.parse(node.attributes) as NodeAttributes;
      const model = getNodeModel(attributes.type);
      const text = model.extractText(node.id, attributes);
      if (text) {
        await trx
          .insertInto('node_texts')
          .values({ id: node.id, name: text.name, attributes: text.attributes })
          .execute();
      }
      const mentions = [...model.extractMentions(node.id, attributes)];

      const document = await trx
        .selectFrom('documents')
        .select('content')
        .where('id', '=', node.id)
        .executeTakeFirst();
      if (document) {
        const content = JSON.parse(document.content) as DocumentContent;
        await trx
          .insertInto('document_texts')
          .values({ id: node.id, text: extractDocumentText(node.id, content) })
          .execute();
        mentions.push(...extractBlocksMentions(node.id, content.blocks));
      }
      if (mentions.length === 0) continue;
      await trx
        .insertInto('node_references')
        .values(
          mentions.map((mention) => ({
            node_id: node.id,
            reference_id: mention.target,
            inner_id: mention.id,
            type: 'mention',
            created_at: node.updated_at ?? node.created_at,
            created_by: this.workspace.userId,
          }))
        )
        .onConflict((conflict) => conflict.doNothing())
        .execute();
    }
  }
}

/** The tables every workspace has, seen from a transaction that knows more. */
const asWorkspace = (trx: Transaction<LibraryDatabaseSchema>) =>
  trx as unknown as Transact;

const readName = (node: SelectNode): string | null => {
  const { name } = JSON.parse(node.attributes) as { name?: unknown };
  return typeof name === 'string' ? name : null;
};
