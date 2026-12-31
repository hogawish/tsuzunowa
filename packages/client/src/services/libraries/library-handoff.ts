import { sql } from 'kysely';
import { z } from 'zod/v4';

import type { AppService } from '@colanode/client/services/app-service';
import { EXPORTED_TYPES } from '@colanode/client/services/libraries/library-read-export';
import type { LibraryStorage } from '@colanode/client/services/libraries/library-storage';
import type { LibraryWorkspace } from '@colanode/client/services/libraries/library-workspace';
import {
  type Block,
  createDebugger,
  EditorNodeTypes,
  generateId,
  IdType,
  type RichTextContent,
} from '@colanode/core';

const debug = createDebugger('desktop:service:library-handoff');

const PAGES = 'pages.zip';
const MOVE = 'move.json';
const PROGRESS = 'progress.json';
const RESULT = 'result.json';
const CHUNK = 8 * 1024 * 1024;
const DOCUMENTS_AT_ONCE = 200;

const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const handoffId = z.string().regex(/^[a-z0-9]{1,64}$/);

const moveSchema = z.object({
  format: z.literal('tsuzunowa-move'),
  version: z.literal(1),
  id: handoffId,
  libraryId: z.string(),
  userId: z.string(),
  nodeId: id,
  name: z.string(),
  createdAt: z.string(),
  file: z.object({ size: z.number(), sha256: z.string() }),
});
type Move = z.infer<typeof moveSchema>;

const resultSchema = z.discriminatedUnion('result', [
  z.object({
    format: z.literal('tsuzunowa-move-result'),
    version: z.literal(1),
    id: handoffId,
    result: z.literal('received'),
    sha256: z.string(),
    origin: z.string().regex(/^https?:\/\/[^/?#\s]+$/),
    workspaceId: id,
    nodes: z.record(id, id),
  }),
  z.object({
    format: z.literal('tsuzunowa-move-result'),
    version: z.literal(1),
    id: handoffId,
    result: z.literal('cancelled'),
    /** Why the server gave it back. Nothing when a person cancelled it. */
    reason: z.enum(['outdated', 'on-demand']).optional().catch(undefined),
  }),
]);
type Result = z.infer<typeof resultSchema>;
type Received = Extract<Result, { result: 'received' }>;

/** A page on its way to a shared workspace. It can only be read meanwhile. */
export type LibraryHandoff = { id: string; nodeId: string; name: string };
export type LibraryHandoffEnd = LibraryHandoff & {
  /** Kept: it arrived, and is still here because something did not add up. */
  outcome: 'received' | 'cancelled' | 'kept';
  url?: string;
  /** Why the server did not take one that was cancelled. */
  reason?: 'outdated' | 'on-demand';
};
export type LibraryHandoffs = {
  waiting: LibraryHandoff[];
  ended: LibraryHandoffEnd[];
};

/**
 * Hands pages over to the app that opens a server. The two share a folder and
 * nothing else. What each of them writes there, and when, is in
 * docs/tsuzunowa-handoff.md.
 */
export class LibraryHandoffService {
  /** Those this run of the app is still writing the file of. */
  private readonly preparing = new Set<string>();

  constructor(
    private readonly app: AppService,
    private readonly storage: LibraryStorage
  ) {}

  /** Makes a page and all that is below it read-only, before it is read. */
  public async begin(
    library: LibraryWorkspace,
    nodeId: string
  ): Promise<LibraryHandoff> {
    // The same kind of id as a library has: letters that suit a folder.
    const id = generateId(IdType.Workspace);
    this.preparing.add(id);
    try {
      return await library.libraryDatabase
        .transaction()
        .execute(async (trx) => {
          const node = await trx
            .selectFrom('nodes')
            .select(['type', 'attributes'])
            .where('id', '=', nodeId)
            .executeTakeFirst();
          if (!node || !['page', 'folder', 'database'].includes(node.type))
            throw new Error('Only pages, folders and databases can be moved.');
          const name = String(JSON.parse(node.attributes).name ?? '');
          await trx
            .insertInto('library_handoffs')
            .values({ id, node_id: nodeId, name })
            .execute();
          // Fails when a part of it is being handed over already.
          await sql`
            insert into library_handoff_nodes (node_id, handoff_id)
              with recursive tree (id) as (
                select ${nodeId}
                union
                select n.id from nodes n join tree on n.parent_id = tree.id
              )
              select id, ${id} from tree
          `
            .execute(trx)
            .catch((error) => {
              throw new Error('A page inside it is being moved already.', {
                cause: error,
              });
            });
          return { id, nodeId, name };
        });
    } catch (error) {
      this.preparing.delete(id);
      throw error;
    }
  }

  /** Puts the file where the other app finds it. */
  public async offer(
    library: LibraryWorkspace,
    { id, nodeId, name }: LibraryHandoff,
    file: { blob: Blob; nodeIds: readonly string[] }
  ): Promise<void> {
    const missing = (await this.readNodeIds(library, id)).find(
      (node) => !file.nodeIds.includes(node)
    );
    if (missing)
      throw new Error(
        'Some of the pages could not be read. Nothing was moved.'
      );

    const folder = this.folder(id);
    await this.app.fs.makeDirectory(folder);
    const pages = this.storage.join(folder, PAGES);
    const target = await this.app.fs.writeStream(pages);
    const writer = target.getWriter();
    for (let at = 0; at < file.blob.size; at += CHUNK)
      await writer.write(
        new Uint8Array(await file.blob.slice(at, at + CHUNK).arrayBuffer())
      );
    await writer.close();

    const move: Move = {
      format: 'tsuzunowa-move',
      version: 1,
      id,
      libraryId: library.workspaceId,
      userId: library.userId,
      nodeId,
      name,
      createdAt: new Date().toISOString(),
      file: { size: file.blob.size, sha256: await this.storage.hash(pages) },
    };
    if ((await this.app.fs.size(pages)) !== move.file.size)
      throw new Error('The file could not be written. Nothing was moved.');
    // Last, because this is what makes the folder count.
    await this.storage.replaceFile(
      this.storage.join(folder, MOVE),
      new TextEncoder().encode(JSON.stringify(move))
    );
    this.preparing.delete(id);
  }

  /** Takes back what was begun and never offered. */
  public async abandon(library: LibraryWorkspace, id: string): Promise<void> {
    await this.release(library, id);
    await this.app.fs.delete(this.folder(id)).catch(() => {});
    this.preparing.delete(id);
  }

  /**
   * Stops one, unless it has arrived by now. `check` says how it ended. The
   * answer is whether part of it may be on the server.
   */
  public async cancel(id: string): Promise<boolean> {
    if (!(await this.readMove(id))) return false;
    const result = await this.settle(id);
    return (
      result?.result === 'cancelled' &&
      this.app.fs.exists(this.storage.join(this.folder(id), PROGRESS))
    );
  }

  /** Finishes what has been answered, and says what is still waiting. */
  public async check(library: LibraryWorkspace): Promise<LibraryHandoffs> {
    const rows = await library.libraryDatabase
      .selectFrom('library_handoffs')
      .selectAll()
      .execute();
    const waiting: LibraryHandoff[] = [];
    const ended: LibraryHandoffEnd[] = [];
    for (const row of rows) {
      const handoff = { id: row.id, nodeId: row.node_id, name: row.name };
      try {
        const end = await this.checkOne(library, handoff);
        if (end === 'waiting') waiting.push(handoff);
        else if (end) ended.push({ ...handoff, ...end });
      } catch (error) {
        debug(`Could not check the move ${row.id}: ${error}`);
        waiting.push(handoff);
      }
    }
    await this.tidy(library, new Set(waiting.map(({ id }) => id)));
    return { waiting, ended };
  }

  private async checkOne(
    library: LibraryWorkspace,
    { id, nodeId }: LibraryHandoff
  ): Promise<
    Pick<LibraryHandoffEnd, 'outcome' | 'url' | 'reason'> | 'waiting' | null
  > {
    if (this.preparing.has(id)) return 'waiting';
    const move = await this.readMove(id);
    if (!move) {
      // Cut off before it was offered, or this library is a copy from then.
      await this.abandon(library, id);
      return null;
    }
    const result = await this.readResult(id);
    if (!result) return 'waiting';
    if (result.result === 'cancelled') {
      await this.release(library, id);
      return { outcome: 'cancelled', reason: result.reason };
    }
    const arrived = await this.finish(library, move, result);
    return {
      outcome: arrived ? 'received' : 'kept',
      ...(Object.hasOwn(result.nodes, nodeId) && {
        url: address(result, nodeId),
      }),
    };
  }

  /** Looks after the folders of this library that no page waits for. */
  private async tidy(
    library: LibraryWorkspace,
    waiting: ReadonlySet<string>
  ): Promise<void> {
    if (!(await this.app.fs.exists(this.storage.handoffs))) return;
    for (const id of await this.app.fs.listFiles(this.storage.handoffs))
      if (!waiting.has(id) && !this.preparing.has(id))
        await this.tidyOne(library, id).catch((error) =>
          debug(`Could not tidy up the move ${id}: ${error}`)
        );
  }

  private async tidyOne(library: LibraryWorkspace, id: string): Promise<void> {
    const move = await this.readMove(id);
    if (move?.libraryId !== library.workspaceId) return;
    // Without an answer, the library went back to a time before this began.
    const result = (await this.readResult(id)) ?? (await this.settle(id));
    if (result?.result === 'received') {
      // The app may have stopped between the trash and the links.
      if (!(await this.isHere(library, move.nodeId)))
        await this.relink(library, result, move);
      await this.app.fs.delete(this.folder(id));
    } else if (result) {
      const progress = this.storage.join(this.folder(id), PROGRESS);
      // The other app still has to remove what it wrote to the server.
      if (await this.app.fs.exists(progress))
        await this.app.fs.delete(this.storage.join(this.folder(id), PAGES));
      else await this.app.fs.delete(this.folder(id));
    }
  }

  private async finish(
    library: LibraryWorkspace,
    move: Move,
    result: Received
  ): Promise<boolean> {
    const isWhole =
      result.sha256 === move.file.sha256 &&
      (await this.readNodeIds(library, move.id)).every((id) =>
        Object.hasOwn(result.nodes, id)
      );
    if (!isWhole || !(await this.isHere(library, move.nodeId))) {
      await this.release(library, move.id);
      return !(await this.isHere(library, move.nodeId));
    }
    await library.trash.add(move.nodeId, move.id);
    await this.relink(library, result, move);
    return true;
  }

  private async release(library: LibraryWorkspace, id: string): Promise<void> {
    await library.libraryDatabase.transaction().execute(async (trx) => {
      await trx
        .deleteFrom('library_handoff_nodes')
        .where('handoff_id', '=', id)
        .execute();
      await trx.deleteFrom('library_handoffs').where('id', '=', id).execute();
    });
  }

  /** Has the pages that stay here lead to where the moved ones are now. */
  private async relink(
    library: LibraryWorkspace,
    result: Received,
    move: Move
  ): Promise<void> {
    const names = new Map([[move.nodeId, move.name]]);
    for (const { id, attributes } of await library.libraryDatabase
      .selectFrom('library_trash_nodes')
      .select(['id', 'attributes'])
      .where('trash_id', '=', move.nodeId)
      .execute())
      names.set(id, String(JSON.parse(attributes).name ?? ''));
    const moved = (id: string) =>
      Object.hasOwn(result.nodes, id) ? address(result, id) : null;
    const change = ({ blocks }: RichTextContent) =>
      relinkBlocks(blocks, {
        moved,
        nameOf: (id) => names.get(id) || 'Untitled',
        workspaceId: library.workspaceId,
      });

    for (let after = ''; ; ) {
      const documents = await library.database
        .selectFrom('documents')
        .select(['id', 'content'])
        .where('id', '>', after)
        .orderBy('id')
        .limit(DOCUMENTS_AT_ONCE)
        .execute();
      if (documents.length === 0) return;
      after = documents[documents.length - 1]!.id;
      for (const { id, content } of documents)
        if ((content.match(/[a-z0-9]{20,64}/g) ?? []).some(moved))
          await library.trash.changeBody(id, change);
    }
  }

  private async isHere(library: LibraryWorkspace, id: string) {
    const node = await library.database
      .selectFrom('nodes')
      .select('id')
      .where('id', '=', id)
      .executeTakeFirst();
    return !!node;
  }

  /** The nodes of one that a file must hold and an answer must name. */
  private async readNodeIds(library: LibraryWorkspace, id: string) {
    const rows = await library.libraryDatabase
      .selectFrom('library_handoff_nodes as held')
      .innerJoin('nodes', 'nodes.id', 'held.node_id')
      .select('nodes.id')
      .where('held.handoff_id', '=', id)
      .where('nodes.type', 'in', EXPORTED_TYPES)
      .execute();
    return rows.map(({ id }) => id);
  }

  private folder(id: string): string {
    return this.storage.join(this.storage.handoffs, id);
  }

  private async settle(id: string): Promise<Result | null> {
    const cancelled = {
      format: 'tsuzunowa-move-result',
      version: 1,
      id,
      result: 'cancelled',
      at: new Date().toISOString(),
    };
    await this.storage.writeOnce(
      this.storage.join(this.folder(id), RESULT),
      new TextEncoder().encode(JSON.stringify(cancelled))
    );
    // It may be the answer of the other app that is there.
    return this.readResult(id);
  }

  private readMove(id: string): Promise<Move | null> {
    return this.read(id, MOVE, moveSchema);
  }

  private readResult(id: string): Promise<Result | null> {
    return this.read(id, RESULT, resultSchema);
  }

  private async read<T extends { id: string }>(
    id: string,
    name: string,
    schema: z.ZodType<T>
  ): Promise<T | null> {
    const path = this.storage.join(this.folder(id), name);
    if (!(await this.app.fs.exists(path))) return null;
    const text = new TextDecoder().decode(await this.app.fs.readFile(path));
    try {
      const value = schema.parse(JSON.parse(text));
      return value.id === id ? value : null;
    } catch (error) {
      // Written by a newer app, perhaps. Nothing may be decided from it.
      debug(`Could not read ${name} of ${id}: ${error}`);
      throw new Error('A move was made by another version of the app.', {
        cause: error,
      });
    }
  }
}

const address = (result: Received, id: string) =>
  `${result.origin}/${result.workspaceId}/${result.nodes[id]}`;

/** Rewrites what shows or links to a moved node. */
export const relinkBlocks = (
  blocks: Record<string, Block>,
  {
    moved,
    nameOf,
    workspaceId,
  }: {
    moved: (id: string) => string | null;
    nameOf: (id: string) => string;
    workspaceId: string;
  }
): void => {
  for (const block of Object.values(blocks)) {
    const linked = block.attrs?.sourceDatabaseId;
    const shown =
      block.type === 'database'
        ? typeof linked === 'string' && linked
          ? linked
          : block.id
        : block.type === EditorNodeTypes.Page ||
            block.type === EditorNodeTypes.Folder
          ? block.id
          : null;
    const href = shown && moved(shown);
    if (href) {
      delete blocks[block.id];
      const id = generateId(IdType.Block);
      blocks[id] = {
        id,
        type: EditorNodeTypes.Paragraph,
        parentId: block.parentId,
        index: block.index,
        ...(block.attrs?.indent && { attrs: { indent: block.attrs.indent } }),
        content: [
          {
            type: 'text',
            text: nameOf(shown),
            marks: [{ type: 'link', attrs: { href } }],
          },
        ],
      };
      continue;
    }
    for (const leaf of block.content ?? [])
      for (const mark of leaf.marks ?? []) {
        if (mark.type !== 'link' || typeof mark.attrs?.href !== 'string')
          continue;
        const target = readLink(mark.attrs.href, workspaceId);
        const next = target && moved(target);
        if (next) mark.attrs = { ...mark.attrs, href: next };
      }
  }
};

/** The page of this library that a link leads to. */
const readLink = (href: string, workspaceId: string): string | null => {
  // A library has no address of its own, only the one of the app it is in.
  const path = /^(?:https?:\/\/tauri\.localhost)?\/([^?#]+)/.exec(href)?.[1];
  const [workspace, ...rest] = path?.split('/').filter(Boolean) ?? [];
  return workspace === workspaceId ? (rest.at(-1) ?? null) : null;
};
