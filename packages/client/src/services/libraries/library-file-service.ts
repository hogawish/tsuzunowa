import { type Transaction } from 'kysely';

import {
  CreateDownload,
  SelectDownload,
  SelectLocalFile,
  WorkspaceDatabaseSchema,
} from '@colanode/client/databases/workspace';
import { eventBus } from '@colanode/client/lib/event-bus';
import {
  mapDownload,
  mapLocalFile,
  mapNode,
} from '@colanode/client/lib/mappers';
import { fetchNodeTree } from '@colanode/client/lib/utils';
import { MutationError, MutationErrorCode } from '@colanode/client/mutations';
import {
  CreatedFileCopy,
  FileService,
} from '@colanode/client/services/workspaces/file-service';
import { DownloadStatus, LocalFile } from '@colanode/client/types/files';
import {
  extractFileSubtype,
  FileAttributes,
  FileStatus,
  generateId,
  IdType,
} from '@colanode/core';

/**
 * The attachments of a library. The file on this device is the original, so
 * it is ready as soon as it is stored, and only the trash removes it.
 */
export class LibraryFileService extends FileService {
  public override async init(): Promise<void> {
    await super.init();
    await this.relocate();
  }

  /**
   * The rows name whole paths. After a library is restored, or its folder is
   * renamed along with the Windows user, those point to another place.
   */
  private async relocate(): Promise<void> {
    const { database, paths } = this.workspace;
    const rows = await database
      .selectFrom('local_files')
      .select(['id', 'path'])
      .execute();
    for (const { id, path } of rows) {
      const name = path.slice(
        Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1
      );
      const current = paths.file(name, '');
      if (current === path) continue;
      await database
        .updateTable('local_files')
        .set({ path: current })
        .where('id', '=', id)
        .execute();
    }
  }

  public override async createFile(
    fileId: string,
    tempFileId: string,
    parentId: string
  ): Promise<void> {
    const { database, nodes } = this.workspace;
    const tempFile = await this.app.database
      .selectFrom('temp_files')
      .selectAll()
      .where('id', '=', tempFileId)
      .executeTakeFirst();
    if (!tempFile) {
      throw new MutationError(
        MutationErrorCode.FileNotFound,
        'The file you are trying to add does not exist.'
      );
    }

    const tree = await fetchNodeTree(database, parentId);
    if (tree[tree.length - 1]?.id !== parentId) {
      throw new MutationError(
        MutationErrorCode.NodeNotFound,
        'The page this file belongs to does not exist.'
      );
    }

    const attributes: FileAttributes = {
      type: 'file',
      subtype: extractFileSubtype(tempFile.mime_type),
      parentId,
      name: tempFile.name,
      originalName: tempFile.name,
      extension: tempFile.extension,
      mimeType: tempFile.mime_type,
      size: tempFile.size,
      status: FileStatus.Ready,
      version: generateId(IdType.Version),
    };
    const prepared = nodes.prepareNode(fileId, attributes, tree);

    // The bytes come first. If the app stops in between, a file nobody refers
    // to is left, and not an attachment without its content.
    const path = this.buildFilePath(fileId, tempFile.extension);
    await this.app.fs.makeDirectory(this.filesDir);
    await this.app.fs.copy(tempFile.path, path);

    const now = new Date().toISOString();
    let created;
    try {
      created = await database.transaction().execute(async (trx) => {
        const node = await nodes.writeNode(trx, prepared);
        const localFile = await trx
          .insertInto('local_files')
          .values({
            id: fileId,
            version: attributes.version,
            created_at: now,
            path,
            opened_at: now,
            download_status: DownloadStatus.Completed,
            download_progress: 100,
            download_completed_at: now,
            download_error_code: null,
            download_error_message: null,
            download_retries: 0,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        return { node, localFile };
      });
    } catch (error) {
      await this.app.fs.delete(path);
      throw error;
    }

    nodes.publishNodeCreated(created.node);
    await this.publishCopy({ localFile: created.localFile });
    await this.workspace.mutations.scheduleSync();

    await this.app.fs.delete(tempFile.path);
    await this.app.database
      .deleteFrom('temp_files')
      .where('id', '=', tempFileId)
      .execute();
  }

  public override async writeCopy(
    trx: Transaction<WorkspaceDatabaseSchema>,
    fileId: string
  ): Promise<CreatedFileCopy> {
    const localFile = await trx
      .updateTable('local_files')
      .set({
        download_status: DownloadStatus.Completed,
        download_progress: 100,
        download_completed_at: new Date().toISOString(),
      })
      .where('id', '=', fileId)
      .returningAll()
      .executeTakeFirstOrThrow();
    return { localFile };
  }

  /** Nobody but the owner is here, and no server that could refuse. */
  public override async canDownload(): Promise<boolean> {
    return true;
  }

  /** There is nowhere to download from, so a lost file is not asked for. */
  public override async getLocalFile(
    fileId: string
  ): Promise<LocalFile | null> {
    return super.getLocalFile(fileId, false);
  }

  /** Saves an attachment to a place the person chose. */
  public override async initManualDownload(
    fileId: string,
    path: string
  ): Promise<SelectDownload | null> {
    const { database, workspaceId, userId, accountId } = this.workspace;
    const node = await database
      .selectFrom('nodes')
      .selectAll()
      .where('id', '=', fileId)
      .executeTakeFirst();
    const file = node ? mapNode(node) : null;
    const held = await database
      .selectFrom('local_files')
      .select('path')
      .where('id', '=', fileId)
      .executeTakeFirst();
    if (
      file?.type !== 'file' ||
      !held ||
      !(await this.app.fs.exists(held.path))
    ) {
      throw new MutationError(
        MutationErrorCode.FileNotFound,
        'This attachment is missing from the library.'
      );
    }

    await this.app.fs.copy(held.path, path);
    const now = new Date().toISOString();
    const download = await database
      .insertInto('downloads')
      .values({
        id: generateId(IdType.Download),
        file_id: fileId,
        version: file.version,
        name: this.app.path.filename(path),
        path,
        size: file.size,
        mime_type: file.mimeType,
        status: DownloadStatus.Completed,
        progress: 100,
        retries: 0,
        created_at: now,
        started_at: now,
        completed_at: now,
        // A required column that the schema no longer lists.
        type: 0,
      } as CreateDownload)
      .returningAll()
      .executeTakeFirstOrThrow();
    eventBus.publish({
      type: 'download.created',
      workspace: { workspaceId, userId, accountId },
      download: mapDownload(download),
    });
    return download;
  }

  /** The cleanup is for a cache. Here it would remove the only copy. */
  public override async cleanupFiles(): Promise<void> {}

  /** Nothing here can be downloaded again. */
  public override async clearFiles(): Promise<{
    unsent: number;
    open: number;
  }> {
    return { unsent: 0, open: 0 };
  }

  /** Removes the bytes of attachments that left the trash for good. */
  public async deleteStored(files: SelectLocalFile[]): Promise<void> {
    const { workspaceId, userId, accountId } = this.workspace;
    for (const file of files) {
      await this.app.fs.delete(file.path);
      eventBus.publish({
        type: 'local.file.deleted',
        workspace: { workspaceId, userId, accountId },
        localFile: mapLocalFile(file, ''),
      });
    }
  }
}
