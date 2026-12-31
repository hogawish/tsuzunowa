import { Kysely } from 'kysely';
import ms from 'ms';

import { eventBus } from '@colanode/client/lib/event-bus';
import { mapUser } from '@colanode/client/lib/mappers';
import { AppService } from '@colanode/client/services/app-service';
import {
  asLibraryError,
  checkLibraryDatabase,
  claimLibraryDatabase,
  LibraryDatabaseSchema,
  migrateLibrary,
  readLibraryVersion,
  snapshotLibraryDatabase,
} from '@colanode/client/services/libraries/library-database';
import {
  type LibraryHandoff,
  LibraryHandoffService,
  type LibraryPageHandoffs,
} from '@colanode/client/services/libraries/library-handoff';
import { HandoffFiles } from '@colanode/client/services/libraries/library-handoff-files';
import {
  type LibrarySpace,
  readLibrarySpaces,
} from '@colanode/client/services/libraries/library-read-export';
import { LibraryStorage } from '@colanode/client/services/libraries/library-storage';
import { TRASH_KEPT_FOR } from '@colanode/client/services/libraries/library-trash';
import {
  LibraryCopies,
  libraryCopiesSchema,
  LIBRARY_FORMAT,
  LibraryError,
  LibraryManifest,
  type LibraryMoved,
  libraryMovedSchema,
} from '@colanode/client/services/libraries/library-types';
import { LibraryWorkspace } from '@colanode/client/services/libraries/library-workspace';
import {
  type LibrarySize,
  type LibraryWorkspaceEnd,
  type LibraryWorkspaceHandoff,
  LibraryWorkspaceHandoffs,
} from '@colanode/client/services/libraries/library-workspace-handoff';
import { createDebugger, generateId, IdType, UserStatus } from '@colanode/core';

const debug = createDebugger('desktop:service:library');

const DAILY = 'daily-';
const UPGRADE = 'upgrade-';
const DAILY_KEPT = 7;
const UPGRADES_KEPT = 2;
const BEFORE = 'before-';
const BEFORE_KEPT = 3;
export const EXPORT_REMINDER_AFTER = ms('7 days');
const COPIES_KEPT = 3;
const COPY_AFTER = ms('1 day');
const COPY_FAILURE_SHOWN_AFTER = ms('3 days');
// The name is fixed, so what a closed app leaves behind is written over.
const COPY_SNAPSHOT = 'copy.db';
const MOVED = 'moved.json';
/** At the end of the name of a folder that is being removed for good. */
const REMOVED = '.removed';

export type LibraryBackup = { name: string; createdAt: string };

export type LibraryHandoffs = LibraryPageHandoffs & {
  /** The library itself, when it is to be moved as a whole. */
  workspace: LibraryWorkspaceHandoff | null;
  /** How that ended. One that was received is closed, and in the trash. */
  workspaceEnd: LibraryWorkspaceEnd | null;
};

/** Opens, creates and looks after the libraries of this device. */
export class LibraryService {
  private readonly app: AppService;
  private readonly storage: LibraryStorage;
  private readonly handoffs: LibraryHandoffService;
  private readonly whole: LibraryWorkspaceHandoffs;
  private readonly opened = new Map<string, LibraryWorkspace>();
  // Two callers opening one library would otherwise fight over its lock.
  private queue: Promise<unknown> = Promise.resolve();
  private copying: Promise<void> | undefined;

  constructor(app: AppService, storage: LibraryStorage) {
    this.app = app;
    this.storage = storage;
    const files = new HandoffFiles(app, storage);
    this.handoffs = new LibraryHandoffService(files);
    this.whole = new LibraryWorkspaceHandoffs(files);
  }

  /** Those that can be opened, without what is in the trash. */
  public async list(): Promise<LibraryManifest[]> {
    const manifests = await this.storage.listManifests();
    const moved = await Promise.all(
      manifests.map(({ id }) => this.isMoved(id))
    );
    return manifests.filter((_, index) => !moved[index]);
  }

  /** Whether it is in the trash, because it is on a server now. */
  public isMoved(id: string): Promise<boolean> {
    return this.app.fs.exists(this.movedPath(id));
  }

  /** The trash, the latest first. What is over its time is removed. */
  public listMoved(now = Date.now()): Promise<LibraryMoved[]> {
    return this.inTurn(async () => {
      const found: LibraryMoved[] = [];
      for (const { id, name } of await this.storage.listManifests()) {
        const moved = await this.readMoved(id);
        if (!moved) continue;
        const expires = new Date(moved.movedAt).getTime() + TRASH_KEPT_FOR;
        if (expires <= now) {
          await this.remove(id).catch((error) =>
            debug(`Could not remove library ${id}: ${error}`)
          );
          continue;
        }
        found.push({
          id,
          name,
          movedAt: moved.movedAt,
          expiresAt: new Date(expires).toISOString(),
          origin: moved.origin,
          url: `${moved.origin}/${moved.workspaceId}`,
        });
      }
      await this.whole.tidyMoved((source) =>
        found.some(({ id }) => id === source)
      );
      return found.sort((a, b) => (a.movedAt < b.movedAt ? 1 : -1));
    });
  }

  /**
   * Takes a library out of the trash. It is apart from the one on the server
   * from then on.
   */
  public restoreMoved(id: string): Promise<void> {
    return this.inTurn(async () => {
      const manifest = await this.readManifest(id);
      if (!(await this.isMoved(id))) return;
      const library = await this.start(manifest);
      try {
        // The app may have stopped before it let go of it.
        await this.whole.release(library);
      } finally {
        await this.stop(library);
      }
      await this.app.fs.delete(this.movedPath(id));
    });
  }

  /** Removes a library in the trash for good, and never another one. */
  public deleteMoved(id: string): Promise<void> {
    return this.inTurn(async () => {
      if (await this.isMoved(id)) await this.remove(id);
    });
  }

  private movedPath(id: string): string {
    return this.storage.join(this.storage.paths(id).directory, MOVED);
  }

  private async readMoved(id: string) {
    if (!(await this.isMoved(id))) return null;
    try {
      const bytes = await this.app.fs.readFile(this.movedPath(id));
      return libraryMovedSchema.parse(
        JSON.parse(new TextDecoder().decode(bytes))
      );
    } catch (error) {
      debug(`Could not read where library ${id} is: ${error}`);
      return null;
    }
  }

  private async remove(id: string): Promise<void> {
    const { directory } = this.storage.paths(id);
    // Cut off half way, a folder under its own name could be taken for a
    // library that is damaged.
    await this.storage.rename(directory, directory + REMOVED);
    await this.app.fs.delete(directory + REMOVED);
    // The copies in a folder that a person chose are theirs, and stay.
    await this.app.metadata.delete('library', `copies.${id}`);
  }

  public getOpen(id: string): LibraryWorkspace | null {
    return this.opened.get(id) ?? null;
  }

  public create(name: string): Promise<LibraryWorkspace> {
    return this.inTurn(async () => {
      const now = new Date().toISOString();
      const manifest: LibraryManifest = {
        format: LIBRARY_FORMAT,
        id: generateId(IdType.Workspace),
        name: name.trim(),
        userId: generateId(IdType.User),
        accountId: generateId(IdType.Account),
        createdAt: now,
        exportedAt: null,
        exportedRevision: null,
      };
      if (!manifest.name) throw new Error('A workspace needs a name.');

      const library = await this.start(manifest);
      try {
        await library.database
          .insertInto('users')
          .values({
            id: manifest.userId,
            email: '',
            name: manifest.name,
            avatar: null,
            custom_name: null,
            custom_avatar: null,
            role: 'owner',
            status: UserStatus.Active,
            created_at: now,
            updated_at: null,
            revision: '0',
          })
          .execute();
        await library.nodes.createNode({
          id: generateId(IdType.Space),
          parentId: null,
          attributes: {
            type: 'space',
            name: 'Home',
            visibility: 'private',
            collaborators: { [manifest.userId]: 'admin' },
          },
        });
        // A folder without a manifest is no library, so this comes last.
        await this.storage.writeManifest(manifest);
      } catch (error) {
        await this.stop(library);
        throw error;
      }
      return library;
    });
  }

  public open(id: string): Promise<LibraryWorkspace> {
    return this.inTurn(async () => {
      const current = this.opened.get(id);
      if (current) return current;
      const manifest = await this.readManifest(id);
      if (await this.isMoved(id))
        throw new LibraryError('not_found', 'This workspace is in the trash.');
      if (!(await this.app.fs.exists(this.storage.paths(id).database))) {
        // Opening it would make a new, empty database under the old name.
        throw new LibraryError(
          'damaged',
          'The database of this workspace is missing.'
        );
      }

      const library = await this.start(manifest);
      await this.lookAfter(library).catch((error) =>
        debug(`Could not look after library ${id}: ${error}`)
      );
      return library;
    });
  }

  public close(id: string): Promise<void> {
    return this.inTurn(async () => {
      const library = this.opened.get(id);
      if (library) await this.stop(library);
    });
  }

  public async closeAll(): Promise<void> {
    for (const id of [...this.opened.keys()]) await this.close(id);
  }

  /** Changes the name, which the library itself and its owner go by. */
  public rename(id: string, name: string): Promise<void> {
    return this.inTurn(async () => {
      const library = this.opened.get(id);
      if (!library)
        throw new LibraryError('not_found', 'This workspace is not open.');
      const renamed = name.trim();
      if (!renamed) throw new Error('A workspace needs a name.');
      await this.storage.writeManifest({
        ...(await this.readManifest(id)),
        name: renamed,
      });
      const user = await library.database
        .updateTable('users')
        .set({ name: renamed, updated_at: new Date().toISOString() })
        .where('id', '=', library.userId)
        .returningAll()
        .executeTakeFirst();
      library.workspace.name = renamed;

      eventBus.publish({
        type: 'workspace.updated',
        workspace: { ...library.workspace },
      });
      if (user) {
        eventBus.publish({
          type: 'user.updated',
          workspace: {
            workspaceId: library.workspaceId,
            userId: library.userId,
            accountId: library.accountId,
          },
          user: mapUser(user),
        });
      }
    });
  }

  public async listBackups(id: string): Promise<LibraryBackup[]> {
    const { backups } = this.storage.paths(id);
    if (!(await this.app.fs.exists(backups))) return [];
    return (await this.app.fs.listFiles(backups))
      .flatMap((name) => {
        const at = /^(?:daily|upgrade|before)-(\d+)\.db$/.exec(name)?.[1];
        return at
          ? [{ name, createdAt: new Date(Number(at)).toISOString() }]
          : [];
      })
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  }

  /**
   * Goes back to a copy of the database. The one in use is set aside and not
   * removed, because it may hold more than the copy even when it is damaged.
   * When it is not, it becomes a copy itself, so there is a way back.
   */
  public async restoreBackup(
    id: string,
    name: string
  ): Promise<LibraryWorkspace> {
    await this.copying;
    return this.inTurn(async () => {
      const manifest = await this.readManifest(id);
      if (!(await this.listBackups(id)).some((backup) => backup.name === name))
        throw new LibraryError('not_found', 'This backup does not exist.');
      await this.checkFile(
        this.storage.join(this.storage.paths(id).backups, name)
      );
      const library = this.opened.get(id);
      if (library) {
        await library.mutations.sync();
        await this.backUp(library, BEFORE, BEFORE_KEPT, name);
        await this.stop(library);
      }
      await this.replaceDatabase(id, name);
      await this.expectCopy(id);
      return this.start(manifest);
    });
  }

  /**
   * Writes the whole library to a file, and says which attachments could not
   * be included because they are missing here too.
   */
  public export(id: string, target: string): Promise<{ missing: string[] }> {
    return this.inTurn(async () => {
      const library = this.opened.get(id);
      if (!library)
        throw new LibraryError('not_found', 'This workspace is not open.');
      const paths = this.storage.paths(id);
      await library.mutations.sync();
      // Read before the copy is made. A change in between is then asked for
      // again, and not taken for one the file holds.
      const manifest: LibraryManifest = {
        ...(await this.readManifest(id)),
        exportedRevision: await library.getRevision(),
        exportedAt: new Date().toISOString(),
      };

      await this.app.fs.makeDirectory(paths.backups);
      const snapshot = this.storage.join(
        paths.backups,
        `export-${Date.now()}.db`
      );
      let held: Set<string>;
      try {
        await snapshotLibraryDatabase(library.libraryDatabase, snapshot);
        held = new Set(
          await this.storage.writeArchive({
            database: snapshot,
            files: paths.files,
            manifest,
            target,
          })
        );
      } finally {
        await this.app.fs.delete(snapshot).catch(() => {});
      }
      await this.storage.writeManifest(manifest);

      const files = await library.database
        .selectFrom('local_files')
        .select(['id', 'path'])
        .execute();
      return {
        missing: files
          .filter(({ path }) => !held.has(path.split(/[\\/]/).pop()!))
          .map(({ id }) => id),
      };
    });
  }

  /** Brings back an exported library, on this device or on another one. */
  public async restore(
    source: string,
    replace = false
  ): Promise<LibraryManifest> {
    await this.copying;
    return this.inTurn(async () => {
      // Which library the file holds is not known yet, and an open one could
      // not be set aside.
      if (replace)
        for (const library of [...this.opened.values()])
          await this.stop(library);
      const manifest = await this.storage.readArchive(source, replace);
      await this.expectCopy(manifest.id);
      return manifest;
    });
  }

  /** Whether there is something new that no export holds, and for a while. */
  public async needsExport(id: string, now = Date.now()): Promise<boolean> {
    const library = this.opened.get(id);
    if (!library || (await this.getCopies(id)).isOn) return false;
    const manifest = await this.readManifest(id);
    const since = new Date(manifest.exportedAt ?? manifest.createdAt).getTime();
    if (now - since < EXPORT_REMINDER_AFTER) return false;
    return (await library.getRevision()) !== manifest.exportedRevision;
  }

  /** Starts to move a page to a shared workspace. It is read-only from here. */
  public beginHandoff(id: string, nodeId: string): Promise<LibraryHandoff> {
    return this.withOpen(id, (library) => this.handoffs.begin(library, nodeId));
  }

  /** Hands over the file with the page, for the other app to take. */
  public offerHandoff(
    id: string,
    handoff: LibraryHandoff,
    file: { blob: Blob; nodeIds: readonly string[] }
  ): Promise<void> {
    return this.withOpen(id, (library) =>
      this.handoffs.offer(library, handoff, file)
    );
  }

  public abandonHandoff(id: string, handoffId: string): Promise<void> {
    return this.withOpen(id, (library) =>
      this.handoffs.abandon(library, handoffId)
    );
  }

  public cancelHandoff(handoffId: string): Promise<boolean> {
    return this.handoffs.cancel(handoffId);
  }

  public checkHandoffs(id: string): Promise<LibraryHandoffs> {
    return this.withOpen(id, async (library) => {
      const { handoff, end } = await this.whole.check(library);
      if (end?.outcome === 'received') await this.moveToTrash(library, end);
      const pages =
        end?.outcome === 'received'
          ? { waiting: [], ended: [] }
          : await this.handoffs.check(library);
      return { ...pages, workspace: handoff, workspaceEnd: end };
    });
  }

  private async moveToTrash(
    library: LibraryWorkspace,
    { origin, workspaceId }: LibraryWorkspaceEnd
  ): Promise<void> {
    // First, because from here on nobody opens it by mistake.
    await this.storage.replaceFile(
      this.movedPath(library.workspaceId),
      new TextEncoder().encode(
        JSON.stringify({
          format: LIBRARY_FORMAT,
          id: library.workspaceId,
          movedAt: new Date().toISOString(),
          origin,
          workspaceId,
        })
      )
    );
    await this.stop(library);
  }

  /** How much there is to move when all of a library goes to a server. */
  public measure(id: string): Promise<LibrarySize> {
    return this.withOpen(id, (library) => this.whole.measure(library));
  }

  /** Starts to move all of it. The answer is what the other app is told. */
  public askHandoff(id: string): Promise<string> {
    return this.withOpen(id, (library) => this.whole.ask(library));
  }

  /** Makes all of it read-only, and says which spaces there are. */
  public beginWorkspaceHandoff(
    id: string,
    handoffId: string
  ): Promise<LibrarySpace[]> {
    return this.withOpen(id, async (library) => {
      await this.whole.begin(library, handoffId);
      return readLibrarySpaces(library);
    });
  }

  public offerWorkspaceHandoff(
    id: string,
    handoffId: string,
    file: { blob: Blob; nodeIds: readonly string[] }
  ): Promise<void> {
    return this.withOpen(id, (library) =>
      this.whole.offer(library, handoffId, file)
    );
  }

  public abandonWorkspaceHandoff(id: string, handoffId: string): Promise<void> {
    return this.withOpen(id, (library) =>
      this.whole.abandon(library, handoffId)
    );
  }

  public async getCopies(id: string): Promise<LibraryCopies> {
    const stored = await this.app.metadata.get('library', `copies.${id}`);
    if (stored) return libraryCopiesSchema.parse(JSON.parse(stored.value));
    return {
      isOn: false,
      folder: null,
      names: [],
      pending: null,
      copiedAt: null,
      revision: null,
      failure: null,
    };
  }

  /** Turns the copies on or off, or has them made in another folder. */
  public async setCopies(
    id: string,
    { isOn, folder }: { isOn: boolean; folder: string | null }
  ): Promise<LibraryCopies> {
    // One that is being made would write down the old settings after this.
    await this.copying;
    const copies = await this.getCopies(id);
    await this.writeCopies(id, {
      ...copies,
      // What is in the folder before stays there, and is no longer looked after.
      ...(folder !== copies.folder && {
        folder,
        names: [],
        pending: null,
        copiedAt: null,
        revision: null,
      }),
      isOn: isOn && folder !== null,
      failure: null,
    });
    // At once, so that a folder that does not work shows while it is chosen.
    await this.copyIfDue(id);
    return this.getCopies(id);
  }

  /** Makes a copy when the last one is a day old and something is new. */
  public copyIfDue(id: string, now = Date.now()): Promise<void> {
    this.copying ??= this.copy(id, now)
      .catch((error) => debug(`Could not look after the copies: ${error}`))
      .finally(() => {
        this.copying = undefined;
      });
    return this.copying;
  }

  /** Why there has been no copy for days, or null when nothing is wrong. */
  public async getCopyProblem(
    id: string,
    now = Date.now()
  ): Promise<LibraryCopies['failure']> {
    const { isOn, failure } = await this.getCopies(id);
    if (!isOn || !failure) return null;
    const lasted = now - new Date(failure.since).getTime();
    return lasted >= COPY_FAILURE_SHOWN_AFTER ? failure : null;
  }

  private async copy(id: string, now: number): Promise<void> {
    let copies = await this.getCopies(id);
    const { folder, copiedAt } = copies;
    if (!copies.isOn || folder === null) return;
    if (copiedAt && now - new Date(copiedAt).getTime() < COPY_AFTER) return;

    const paths = this.storage.paths(id);
    const snapshot = this.storage.join(paths.backups, COPY_SNAPSHOT);
    const at = new Date(now);
    const clear = async (name: string) => {
      await this.storage.deleteCopy({ folder, name, id });
      copies = { ...copies, pending: null };
    };
    try {
      if (copies.pending) await clear(copies.pending);
      const manifest = await this.inTurn(async () => {
        const library = this.opened.get(id);
        if (!library) return null;
        await library.mutations.sync();
        const revision = await library.getRevision();
        if (revision === copies.revision) return null;
        await this.app.fs.makeDirectory(paths.backups);
        await this.app.fs.delete(snapshot);
        await snapshotLibraryDatabase(library.libraryDatabase, snapshot);
        return {
          ...(await this.readManifest(id)),
          exportedRevision: revision,
          exportedAt: at.toISOString(),
        };
      });
      if (!manifest) return;

      // The attachments may take minutes, and nobody should wait for them. The
      // name is written down first: if the app is closed on the way, the next
      // copy knows what to clear away.
      const name = nameCopy(manifest.name, at);
      copies = { ...copies, pending: name };
      await this.writeCopies(id, copies);
      await this.storage.writeCopy({
        database: snapshot,
        files: paths.files,
        manifest,
        folder,
        name,
      });
      const names = [...copies.names, name];
      const old = names.slice(0, -COPIES_KEPT);
      const left: string[] = [];
      for (const each of old)
        await this.storage
          .deleteCopy({ folder, name: each, id })
          .catch(() => left.push(each));
      await this.writeCopies(id, {
        ...copies,
        names: [...left, ...names.slice(-COPIES_KEPT)],
        pending: null,
        copiedAt: manifest.exportedAt,
        revision: manifest.exportedRevision,
        failure: null,
      });
    } catch (error) {
      // A file that was there before under this name is not ours to clear away.
      if (error instanceof LibraryError && error.code === 'already_exists')
        copies = { ...copies, pending: null };
      // What cannot be cleared away now is cleared away before the next copy.
      if (copies.pending) await clear(copies.pending).catch(() => {});
      await this.writeCopies(id, {
        ...copies,
        failure: {
          since: copies.failure?.since ?? at.toISOString(),
          message: error instanceof Error ? error.message : String(error),
        },
      });
    } finally {
      await this.app.fs.delete(snapshot).catch(() => {});
    }
  }

  /** What was put back is new, even when it had come as far as the last copy. */
  private async expectCopy(id: string): Promise<void> {
    const copies = await this.getCopies(id);
    if (copies.revision !== null)
      await this.writeCopies(id, { ...copies, revision: null });
  }

  private async writeCopies(id: string, copies: LibraryCopies): Promise<void> {
    await this.app.metadata.set('library', `copies.${id}`, copies);
  }

  private withOpen<T>(
    id: string,
    work: (library: LibraryWorkspace) => Promise<T>
  ): Promise<T> {
    return this.inTurn(async () => {
      const library = this.opened.get(id);
      if (!library)
        throw new LibraryError('not_found', 'This workspace is not open.');
      return work(library);
    });
  }

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.catch(() => {});
    return result;
  }

  private async readManifest(id: string): Promise<LibraryManifest> {
    const manifest = await this.storage.readManifest(id);
    if (!manifest)
      throw new LibraryError('not_found', 'This workspace does not exist.');
    return manifest;
  }

  private async start(manifest: LibraryManifest): Promise<LibraryWorkspace> {
    const { id } = manifest;
    const paths = this.storage.paths(id);
    await this.app.fs.makeDirectory(paths.directory);
    const library = this.build(manifest);
    try {
      const db = library.libraryDatabase;
      await claimLibraryDatabase(db);
      await checkLibraryDatabase(db);
      const version = await readLibraryVersion(db);
      if (version === 'ahead') {
        throw new LibraryError(
          'too_new',
          'This workspace was opened with a newer version of the app. Update the app to open it.'
        );
      }
      if (version === 'behind') await this.upgrade(library);
      await library.init();
      this.app.adoptWorkspace(library);
    } catch (error) {
      await library.dispose().catch(() => {});
      throw asLibraryError(error);
    }
    this.opened.set(id, library);
    return library;
  }

  private build(manifest: LibraryManifest): LibraryWorkspace {
    const paths = this.storage.paths(manifest.id);
    try {
      return new LibraryWorkspace(this.app, manifest, {
        directory: paths.directory,
        database: paths.database,
        files: paths.files,
        file: (id, extension) => this.storage.join(paths.files, id + extension),
      });
    } catch (error) {
      throw asLibraryError(error);
    }
  }

  private async stop(library: LibraryWorkspace): Promise<void> {
    this.opened.delete(library.workspaceId);
    this.app.retireWorkspace(library.userId, library);
    await library.dispose();
  }

  /** Copies the database first, so a failed conversion can be undone. */
  private async upgrade(library: LibraryWorkspace): Promise<void> {
    const id = library.workspaceId;
    const name = await this.backUp(library, UPGRADE, UPGRADES_KEPT);
    try {
      await migrateLibrary(library.libraryDatabase);
    } catch (error) {
      await library.dispose();
      await this.replaceDatabase(id, name);
      throw new LibraryError(
        'upgrade_failed',
        'This workspace could not be converted for this version of the app. It was left as it was.',
        { cause: error }
      );
    }
  }

  /** The upkeep that nobody should have to wait for or be stopped by. */
  private async lookAfter(library: LibraryWorkspace): Promise<void> {
    const latest = (await this.listBackups(library.workspaceId)).find(
      ({ name }) => name.startsWith(DAILY)
    );
    if (
      !latest ||
      Date.now() - new Date(latest.createdAt).getTime() >= ms('1 day')
    )
      await this.backUp(library, DAILY, DAILY_KEPT);
    await library.trash.removeExpired();
  }

  private async backUp(
    library: LibraryWorkspace,
    prefix: string,
    keep: number,
    needed?: string
  ): Promise<string> {
    const id = library.workspaceId;
    const { backups } = this.storage.paths(id);
    await this.app.fs.makeDirectory(backups);
    const name = `${prefix}${Date.now()}.db`;
    const partial = this.storage.join(backups, `${name}.partial`);
    try {
      await snapshotLibraryDatabase(library.libraryDatabase, partial);
      await this.checkFile(partial);
      await this.storage.rename(partial, this.storage.join(backups, name));
    } catch (error) {
      await this.app.fs.delete(partial).catch(() => {});
      throw error;
    }
    const old = (await this.listBackups(id))
      .filter((backup) => backup.name.startsWith(prefix))
      .slice(keep)
      .filter((backup) => backup.name !== needed);
    for (const backup of old)
      await this.app.fs.delete(this.storage.join(backups, backup.name));
    return name;
  }

  private async checkFile(path: string): Promise<void> {
    let db: Kysely<LibraryDatabaseSchema> | undefined;
    try {
      db = this.app.kysely.build<LibraryDatabaseSchema>({
        path,
        readonly: true,
      });
      await checkLibraryDatabase(db, true);
    } catch (error) {
      throw asLibraryError(error);
    } finally {
      await db?.destroy();
    }
  }

  private async replaceDatabase(id: string, backup: string): Promise<void> {
    const { database, backups } = this.storage.paths(id);
    const incoming = `${database}.incoming`;
    await this.app.fs.copy(this.storage.join(backups, backup), incoming);

    // The log belongs to the database next to it. Left behind, it would be
    // read into the one that takes its place.
    const aside = `${database}.replaced-${Date.now()}`;
    for (const suffix of ['-wal', '-shm', ''])
      if (await this.app.fs.exists(database + suffix))
        await this.storage.rename(database + suffix, aside + suffix);
    await this.storage.rename(incoming, database);
  }
}

const nameCopy = (library: string, at: Date): string => {
  // Windows refuses some characters, and a name must not start with a dot.
  const name = [...library]
    .slice(0, 80)
    .join('')
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f-\u009f]/g, '_')
    .replace(/^\./, '_');
  // Swedish writes a date the way it sorts. Two may be made in one second.
  const time = at.toLocaleString('sv').replaceAll(':', '');
  const rest = String(at.getMilliseconds()).padStart(3, '0');
  return `${name} ${time}-${rest}.zip`;
};
