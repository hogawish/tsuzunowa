import { z } from 'zod/v4';

import type { AppService } from '@colanode/client/services/app-service';
import type { LibraryStorage } from '@colanode/client/services/libraries/library-storage';
import { createDebugger } from '@colanode/core';

const debug = createDebugger('desktop:service:library-handoff');

const PAGES = 'pages.zip';
const MOVE = 'move.json';
const WORKSPACE = 'workspace.json';
const TARGET = 'target.json';
const START = 'start.json';
const PROGRESS = 'progress.json';
const RESULT = 'result.json';
const OPENED = 'opened.json';
const CHUNK = 8 * 1024 * 1024;

const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const handoffId = z.string().regex(/^[a-z0-9]{1,64}$/);
const origin = z.string().regex(/^https?:\/\/[^/?#\s]+$/);

const moveSchema = z.object({
  format: z.literal('tsuzunowa-move'),
  version: z.literal(1),
  id: handoffId,
  libraryId: z.string(),
  userId: z.string(),
  /** The page. For a whole workspace, the id of the library itself. */
  nodeId: id,
  kind: z.literal('workspace').optional(),
  name: z.string(),
  createdAt: z.string(),
  file: z.object({ size: z.number(), sha256: z.string() }),
});
export type HandoffMove = z.infer<typeof moveSchema>;

const workspaceSchema = z.object({
  format: z.literal('tsuzunowa-move-workspace'),
  version: z.literal(1),
  id: handoffId,
  /** The library. A server remembers by it what was approved. */
  source: z.string(),
  name: z.string(),
  nodes: z.number(),
  files: z.number(),
  fileBytes: z.number(),
  createdAt: z.string(),
});
export type HandoffWorkspace = z.infer<typeof workspaceSchema>;

const resultSchema = z.discriminatedUnion('result', [
  z.object({
    format: z.literal('tsuzunowa-move-result'),
    version: z.literal(1),
    id: handoffId,
    result: z.literal('received'),
    sha256: z.string(),
    origin,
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
export type HandoffResult = z.infer<typeof resultSchema>;
export type HandoffReceived = Extract<HandoffResult, { result: 'received' }>;

const targetSchema = z.object({ origin });

/**
 * The folder this app shares with the one that opens a server. What each of
 * them writes there, and when, is in docs/tsuzunowa-handoff.md.
 */
export class HandoffFiles {
  constructor(
    private readonly app: AppService,
    private readonly storage: LibraryStorage
  ) {}

  public async list(): Promise<string[]> {
    if (!(await this.app.fs.exists(this.storage.handoffs))) return [];
    return this.app.fs.listFiles(this.storage.handoffs);
  }

  /** Puts the file there, and then what makes the folder count. */
  public async offer(
    facts: Pick<
      HandoffMove,
      'id' | 'libraryId' | 'userId' | 'nodeId' | 'kind' | 'name'
    >,
    blob: Blob
  ): Promise<void> {
    await this.app.fs.makeDirectory(this.path(facts.id));
    const pages = this.path(facts.id, PAGES);
    // One that was cut off is made anew, and never gone on with.
    await this.app.fs.delete(pages);
    const target = await this.app.fs.writeStream(pages);
    const writer = target.getWriter();
    for (let at = 0; at < blob.size; at += CHUNK)
      await writer.write(
        new Uint8Array(await blob.slice(at, at + CHUNK).arrayBuffer())
      );
    await writer.close();

    const move: HandoffMove = {
      format: 'tsuzunowa-move',
      version: 1,
      ...facts,
      createdAt: new Date().toISOString(),
      file: { size: blob.size, sha256: await this.storage.hash(pages) },
    };
    if ((await this.app.fs.size(pages)) !== blob.size)
      throw new Error('The file could not be written. Nothing was moved.');
    await this.replace(facts.id, MOVE, move);
  }

  public async writeWorkspace(workspace: HandoffWorkspace): Promise<void> {
    await this.app.fs.makeDirectory(this.path(workspace.id));
    await this.replace(workspace.id, WORKSPACE, workspace);
  }

  /** Cancels one that has not ended yet, and says how it did end. */
  public async settle(id: string): Promise<HandoffResult | null> {
    const cancelled = {
      format: 'tsuzunowa-move-result',
      version: 1,
      id,
      result: 'cancelled',
      at: new Date().toISOString(),
    };
    await this.storage.writeOnce(
      this.path(id, RESULT),
      new TextEncoder().encode(JSON.stringify(cancelled))
    );
    // It may be the answer of the other app that is there.
    return this.readResult(id);
  }

  public readMove(id: string): Promise<HandoffMove | null> {
    return this.read(id, MOVE, moveSchema);
  }

  public readWorkspace(id: string): Promise<HandoffWorkspace | null> {
    return this.read(id, WORKSPACE, workspaceSchema);
  }

  public readResult(id: string): Promise<HandoffResult | null> {
    return this.read(id, RESULT, resultSchema);
  }

  /** The server that a person picked. */
  public async readOrigin(id: string): Promise<string | null> {
    const path = this.path(id, TARGET);
    if (!(await this.app.fs.exists(path))) return null;
    const text = new TextDecoder().decode(await this.app.fs.readFile(path));
    return targetSchema.parse(JSON.parse(text)).origin;
  }

  /** Whether the other app asked for the file of a workspace. */
  public isRequested(id: string): Promise<boolean> {
    return this.app.fs.exists(this.path(id, START));
  }

  /** Whether some of it may be on the server. */
  public isBegun(id: string): Promise<boolean> {
    return this.app.fs.exists(this.path(id, PROGRESS));
  }

  public isOpened(id: string): Promise<boolean> {
    return this.app.fs.exists(this.path(id, OPENED));
  }

  public delete(id: string): Promise<void> {
    return this.app.fs.delete(this.path(id));
  }

  public deletePages(id: string): Promise<void> {
    return this.app.fs.delete(this.path(id, PAGES));
  }

  /** After a cancelled one, unless the other app still needs the folder. */
  public async clear(id: string): Promise<void> {
    // It has to remove from the server what it wrote.
    if (await this.isBegun(id)) await this.deletePages(id);
    else await this.delete(id);
  }

  private path(id: string, ...name: string[]): string {
    return this.storage.join(this.storage.handoffs, id, ...name);
  }

  private replace(id: string, name: string, value: object): Promise<void> {
    return this.storage.replaceFile(
      this.path(id, name),
      new TextEncoder().encode(JSON.stringify(value))
    );
  }

  private async read<T extends { id: string }>(
    id: string,
    name: string,
    schema: z.ZodType<T>
  ): Promise<T | null> {
    const path = this.path(id, name);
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
