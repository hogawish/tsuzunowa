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
import { LibraryStorage } from '@colanode/client/services/libraries/library-storage';
import {
  LIBRARY_FORMAT,
  LibraryError,
  LibraryManifest,
} from '@colanode/client/services/libraries/library-types';
import { LibraryWorkspace } from '@colanode/client/services/libraries/library-workspace';
import { createDebugger, generateId, IdType, UserStatus } from '@colanode/core';

const debug = createDebugger('desktop:service:library');

const DAILY = 'daily-';
const UPGRADE = 'upgrade-';
const DAILY_KEPT = 7;
const UPGRADES_KEPT = 2;
const BEFORE = 'before-';
const BEFORE_KEPT = 3;
export const EXPORT_REMINDER_AFTER = ms('7 days');

export type LibraryBackup = { name: string; createdAt: string };

/** Opens, creates and looks after the libraries of this device. */
export class LibraryService {
  private readonly app: AppService;
  private readonly storage: LibraryStorage;
  private readonly opened = new Map<string, LibraryWorkspace>();
  // Two callers opening one library would otherwise fight over its lock.
  private queue: Promise<unknown> = Promise.resolve();

  constructor(app: AppService, storage: LibraryStorage) {
    this.app = app;
    this.storage = storage;
  }

  public list(): Promise<LibraryManifest[]> {
    return this.storage.listManifests();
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
      if (!manifest.name) throw new Error('A library needs a name.');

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
      if (!(await this.app.fs.exists(this.storage.paths(id).database))) {
        // Opening it would make a new, empty database under the old name.
        throw new LibraryError(
          'damaged',
          'The database of this library is missing.'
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
        throw new LibraryError('not_found', 'This library is not open.');
      const renamed = name.trim();
      if (!renamed) throw new Error('A library needs a name.');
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
  public restoreBackup(id: string, name: string): Promise<LibraryWorkspace> {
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
        throw new LibraryError('not_found', 'This library is not open.');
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
  public restore(source: string, replace = false): Promise<LibraryManifest> {
    return this.inTurn(async () => {
      // Which library the file holds is not known yet, and an open one could
      // not be set aside.
      if (replace)
        for (const library of [...this.opened.values()])
          await this.stop(library);
      return this.storage.readArchive(source, replace);
    });
  }

  /** Whether there is something new that no export holds, and for a while. */
  public async needsExport(id: string, now = Date.now()): Promise<boolean> {
    const library = this.opened.get(id);
    if (!library) return false;
    const manifest = await this.readManifest(id);
    const since = new Date(manifest.exportedAt ?? manifest.createdAt).getTime();
    if (now - since < EXPORT_REMINDER_AFTER) return false;
    return (await library.getRevision()) !== manifest.exportedRevision;
  }

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.catch(() => {});
    return result;
  }

  private async readManifest(id: string): Promise<LibraryManifest> {
    const manifest = await this.storage.readManifest(id);
    if (!manifest)
      throw new LibraryError('not_found', 'This library does not exist.');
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
          'This library was opened with a newer version of the app. Update the app to open it.'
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
        'This library could not be converted for this version of the app. It was left as it was.',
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
