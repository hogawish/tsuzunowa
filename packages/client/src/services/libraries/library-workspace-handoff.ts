import { sql } from 'kysely';

import type { HandoffFiles } from '@colanode/client/services/libraries/library-handoff-files';
import { EXPORTED_TYPES } from '@colanode/client/services/libraries/library-read-export';
import type { LibraryWorkspace } from '@colanode/client/services/libraries/library-workspace';
import {
  createDebugger,
  generateId,
  IdType,
  type NodeType,
} from '@colanode/core';

const debug = createDebugger('desktop:service:library-workspace-handoff');

/** What a file holds. Everything else belongs to one of these. */
const MOVED_TYPES = ['space', ...EXPORTED_TYPES] as const;

/** How much there is to move. */
export type LibrarySize = { nodes: number; files: number; fileBytes: number };

export type LibraryWorkspaceHandoff = {
  id: string;
  /**
   * asking: the server may be asked for a place, and nothing is moved yet.
   * requested: the file has to be written now.
   * preparing: this run of the app is writing it.
   * moving: the other app has it.
   */
  state: 'asking' | 'requested' | 'preparing' | 'moving';
  /** The server that a person picked. */
  origin: string | null;
};

export type LibraryWorkspaceEnd = {
  id: string;
  /** Kept: it arrived, and is still here because something did not add up. */
  outcome: 'received' | 'cancelled' | 'kept';
  reason?: 'outdated' | 'on-demand';
  origin?: string;
  workspaceId?: string;
};

/**
 * Hands a whole library over to the app that opens a server. Unlike a page,
 * its file is not written before the server has a place for it, and until then
 * the library can be changed as always.
 */
export class LibraryWorkspaceHandoffs {
  private preparing: string | null = null;

  constructor(private readonly files: HandoffFiles) {}

  public async measure(library: LibraryWorkspace): Promise<LibrarySize> {
    const count = (types: readonly NodeType[]) =>
      library.database
        .selectFrom('nodes')
        .select((eb) => eb.fn.countAll<number>().as('count'))
        .select(
          sql<number>`coalesce(sum(json_extract(attributes, '$.size')), 0)`.as(
            'bytes'
          )
        )
        .where('type', 'in', types)
        .executeTakeFirstOrThrow();
    const nodes = await count(MOVED_TYPES);
    const files = await count(['file']);
    return {
      nodes: Number(nodes.count),
      files: Number(files.count),
      fileBytes: Number(files.bytes),
    };
  }

  /**
   * Says that this library is to be moved, and how much there is now. It keeps
   * its number until it is moved or cancelled.
   */
  public async ask(library: LibraryWorkspace): Promise<string> {
    const known = await this.find(library);
    // The size was settled when the file was asked for.
    if (known && (await this.files.isRequested(known))) return known;
    const id = known ?? generateId(IdType.Workspace);
    await this.files.writeWorkspace({
      format: 'tsuzunowa-move-workspace',
      version: 1,
      id,
      source: library.workspaceId,
      name: library.workspace.name,
      ...(await this.measure(library)),
      createdAt: new Date().toISOString(),
    });
    return id;
  }

  /** Makes everything read-only, before it is read. */
  public async begin(library: LibraryWorkspace, id: string): Promise<void> {
    this.preparing = id;
    try {
      await library.libraryDatabase.transaction().execute(async (trx) => {
        const other = await trx
          .selectFrom('library_handoffs')
          .select('id')
          .executeTakeFirst();
        if (other)
          throw new Error(
            'A page is still being moved. Wait until that is done, or cancel it.'
          );
        await trx
          .insertInto('library_handoffs')
          .values({
            id,
            node_id: library.workspaceId,
            name: library.workspace.name,
          })
          .execute();
        // The library itself is among them, which keeps out new spaces.
        await sql`
          insert into library_handoff_nodes (node_id, handoff_id)
            select id, ${id} from nodes
            union all select ${library.workspaceId}, ${id}
        `.execute(trx);
      });
    } catch (error) {
      this.preparing = null;
      throw error;
    }
  }

  public async offer(
    library: LibraryWorkspace,
    id: string,
    file: { blob: Blob; nodeIds: readonly string[] }
  ): Promise<void> {
    const held = new Set(file.nodeIds);
    if ((await this.readNodeIds(library)).some((node) => !held.has(node)))
      throw new Error(
        'Some of the pages could not be read. Nothing was moved.'
      );
    await this.files.offer(
      {
        id,
        libraryId: library.workspaceId,
        userId: library.userId,
        nodeId: library.workspaceId,
        kind: 'workspace',
        name: library.workspace.name,
      },
      file.blob
    );
    this.preparing = null;
  }

  /** The library can be changed again. It is still asked for. */
  public async abandon(library: LibraryWorkspace, id: string): Promise<void> {
    await this.release(library);
    await this.files.deletePages(id).catch(() => {});
    if (this.preparing === id) this.preparing = null;
  }

  public async check(library: LibraryWorkspace): Promise<{
    handoff: LibraryWorkspaceHandoff | null;
    end: LibraryWorkspaceEnd | null;
  }> {
    const held = await library.libraryDatabase
      .selectFrom('library_handoffs')
      .select('id')
      .where('node_id', '=', library.workspaceId)
      .executeTakeFirst();
    const describe = async (
      id: string,
      state: LibraryWorkspaceHandoff['state']
    ) => ({
      handoff: { id, state, origin: await this.files.readOrigin(id) },
      end: null,
    });

    if (held && this.preparing !== held.id) {
      const end = await this.checkHeld(library, held.id);
      if (end) return { handoff: null, end };
      if (await this.files.readMove(held.id))
        return describe(held.id, 'moving');
      // Cut off while the file was written, or the folder is gone. What was
      // written is of no use, and the library may be read anew.
      await this.abandon(library, held.id);
    }
    await this.tidy(library);
    if (this.preparing) return describe(this.preparing, 'preparing');
    const id = await this.find(library);
    if (!id) return { handoff: null, end: null };
    if (!(await this.files.isRequested(id))) return describe(id, 'asking');
    if (await this.files.readMove(id)) {
      // This is a copy of the library from before it was handed over.
      await this.files.settle(id);
      await this.files.clear(id);
      return { handoff: null, end: null };
    }
    return describe(id, 'requested');
  }

  /** Lets go of one that has ended, except of one that arrived. */
  private async checkHeld(
    library: LibraryWorkspace,
    id: string
  ): Promise<LibraryWorkspaceEnd | null> {
    const result = await this.files.readResult(id);
    if (!result) return null;
    if (result.result === 'cancelled') {
      await this.release(library);
      await this.files.clear(id);
      return { id, outcome: 'cancelled', reason: result.reason };
    }
    const move = await this.files.readMove(id);
    const isWhole =
      result.sha256 === move?.file.sha256 &&
      (await this.readNodeIds(library)).every((node) =>
        Object.hasOwn(result.nodes, node)
      );
    if (!isWhole) await this.release(library);
    return {
      id,
      outcome: isWhole ? 'received' : 'kept',
      origin: result.origin,
      workspaceId: result.workspaceId,
    };
  }

  public async release(library: LibraryWorkspace): Promise<void> {
    await library.libraryDatabase.transaction().execute(async (trx) => {
      const whole = trx
        .selectFrom('library_handoffs')
        .select('id')
        .where('node_id', '=', library.workspaceId);
      await trx
        .deleteFrom('library_handoff_nodes')
        .where('handoff_id', 'in', whole)
        .execute();
      await trx
        .deleteFrom('library_handoffs')
        .where('node_id', '=', library.workspaceId)
        .execute();
    });
  }

  /**
   * Removes the folders nobody needs any more. One that arrived is needed until
   * the server has opened it, and until the library is in the trash.
   */
  public async tidyMoved(isMoved: (libraryId: string) => boolean) {
    for (const id of await this.files.list())
      try {
        const source = (await this.files.readWorkspace(id))?.source;
        if (!source || !isMoved(source)) continue;
        const result = await this.files.readResult(id);
        if (result?.result !== 'received') continue;
        if (await this.files.isOpened(id)) await this.files.delete(id);
        else await this.files.deletePages(id);
      } catch (error) {
        debug(`Could not tidy up the move ${id}: ${error}`);
      }
  }

  private async tidy(library: LibraryWorkspace): Promise<void> {
    for (const id of await this.files.list())
      try {
        const workspace = await this.files.readWorkspace(id);
        if (workspace?.source !== library.workspaceId) continue;
        const result = await this.files.readResult(id);
        if (result?.result === 'cancelled') await this.files.clear(id);
      } catch (error) {
        debug(`Could not tidy up the move ${id}: ${error}`);
      }
    // It was taken out of the trash, or did not add up.
    await this.tidyMoved((source) => source === library.workspaceId);
  }

  /** The one that has not ended. */
  private async find(library: LibraryWorkspace): Promise<string | null> {
    for (const id of await this.files.list())
      try {
        const workspace = await this.files.readWorkspace(id);
        if (
          workspace?.source === library.workspaceId &&
          !(await this.files.readResult(id))
        )
          return id;
      } catch (error) {
        debug(`Could not read the move ${id}: ${error}`);
      }
    return null;
  }

  /** What a file must hold and an answer must name. */
  private async readNodeIds(library: LibraryWorkspace): Promise<string[]> {
    const rows = await library.database
      .selectFrom('nodes')
      .select('id')
      .where('type', 'in', MOVED_TYPES)
      .execute();
    return rows.map(({ id }) => id);
  }
}
