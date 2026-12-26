// Modified in the Tsuzunowa fork.
import { HTTPError } from 'ky';
import { type Transaction } from 'kysely';
import ms from 'ms';

import {
  SelectDownload,
  SelectLocalFile,
  SelectNode,
  SelectUpload,
  WorkspaceDatabaseSchema,
} from '@colanode/client/databases/workspace';
import { eventBus } from '@colanode/client/lib/event-bus';
import { isFileUnavailable } from '@colanode/client/lib/ky';
import {
  mapDownload,
  mapLocalFile,
  mapNode,
  mapUpload,
} from '@colanode/client/lib/mappers';
import { fetchNode } from '@colanode/client/lib/utils';
import { MutationError, MutationErrorCode } from '@colanode/client/mutations';
import { AppService } from '@colanode/client/services/app-service';
import { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import {
  DownloadStatus,
  LocalFile,
  UploadStatus,
} from '@colanode/client/types/files';
import { LocalFileNode } from '@colanode/client/types/nodes';
import {
  FileAttributes,
  FileStatus,
  IdType,
  createDebugger,
  extractFileSubtype,
  generateId,
  formatBytes,
} from '@colanode/core';

const debug = createDebugger('desktop:service:file');

export type CreatedFileCopy = {
  localFile: SelectLocalFile;
  upload: SelectUpload;
};

export class FileService {
  private readonly app: AppService;
  private readonly workspace: WorkspaceService;
  private readonly filesDir: string;

  constructor(workspace: WorkspaceService) {
    this.app = workspace.account.app;
    this.workspace = workspace;
    this.filesDir = this.workspace.account.app.path.workspaceFiles(
      this.workspace.userId
    );
  }

  public async init(): Promise<void> {
    await this.app.fs.makeDirectory(this.filesDir);

    // if the download was interrupted, we need to reset the status on app start
    await this.workspace.database
      .updateTable('downloads')
      .set({
        status: DownloadStatus.Pending,
        started_at: null,
        completed_at: null,
        error_code: null,
        error_message: null,
      })
      .where('status', '=', DownloadStatus.Downloading)
      .execute();
  }

  public async createFile(
    fileId: string,
    tempFileId: string,
    parentId: string
  ): Promise<void> {
    const tempFile = await this.app.database
      .selectFrom('temp_files')
      .selectAll()
      .where('id', '=', tempFileId)
      .executeTakeFirst();

    if (!tempFile) {
      throw new MutationError(
        MutationErrorCode.FileNotFound,
        'The file you are trying to upload does not exist.'
      );
    }

    const fileSize = BigInt(tempFile.size);

    if (this.workspace.maxFileSize) {
      const maxFileSize = BigInt(this.workspace.maxFileSize);
      if (fileSize > maxFileSize) {
        throw new MutationError(
          MutationErrorCode.FileTooLarge,
          'The file you are trying to upload is too large. The maximum file size is ' +
            formatBytes(maxFileSize)
        );
      }
    }

    const node = await fetchNode(this.workspace.database, parentId);
    if (!node) {
      throw new MutationError(
        MutationErrorCode.NodeNotFound,
        'There was an error while creating the file. Please make sure you have access to this node.'
      );
    }

    const destinationFilePath = this.buildFilePath(fileId, tempFile.extension);
    await this.app.fs.makeDirectory(this.filesDir);
    await this.app.fs.copy(tempFile.path, destinationFilePath);
    await this.app.fs.delete(tempFile.path);

    const attributes: FileAttributes = {
      type: 'file',
      subtype: extractFileSubtype(tempFile.mime_type),
      parentId: parentId,
      name: tempFile.name,
      originalName: tempFile.name,
      extension: tempFile.extension,
      mimeType: tempFile.mime_type,
      size: tempFile.size,
      status: FileStatus.Pending,
      version: generateId(IdType.Version),
    };

    const createdNode = await this.workspace.nodes.createNode({
      id: fileId,
      attributes: attributes,
      parentId: parentId,
    });

    const createdLocalFile = await this.workspace.database
      .insertInto('local_files')
      .returningAll()
      .values({
        id: fileId,
        version: generateId(IdType.Version),
        created_at: new Date().toISOString(),
        path: this.buildFilePath(fileId, tempFile.extension),
        opened_at: new Date().toISOString(),
        download_status: DownloadStatus.Completed,
        download_progress: 100,
        download_completed_at: new Date().toISOString(),
        download_error_code: null,
        download_error_message: null,
        download_retries: 0,
      })
      .executeTakeFirst();

    if (!createdLocalFile) {
      throw new MutationError(
        MutationErrorCode.FileCreateFailed,
        'Failed to create file state'
      );
    }

    const createdUpload = await this.workspace.database
      .insertInto('uploads')
      .returningAll()
      .values({
        file_id: fileId,
        status: UploadStatus.Pending,
        retries: 0,
        created_at: createdNode.created_at,
        progress: 0,
      })
      .executeTakeFirst();

    if (!createdUpload) {
      throw new MutationError(
        MutationErrorCode.FileCreateFailed,
        'Failed to create upload'
      );
    }

    await this.app.database
      .deleteFrom('temp_files')
      .where('id', '=', tempFileId)
      .execute();

    const url = await this.app.fs.url(createdLocalFile.path);
    eventBus.publish({
      type: 'local.file.created',
      workspace: {
        workspaceId: this.workspace.workspaceId,
        userId: this.workspace.userId,
        accountId: this.workspace.accountId,
      },
      localFile: mapLocalFile(createdLocalFile, url),
    });

    eventBus.publish({
      type: 'upload.created',
      workspace: {
        workspaceId: this.workspace.workspaceId,
        userId: this.workspace.userId,
        accountId: this.workspace.accountId,
      },
      upload: mapUpload(createdUpload),
    });

    this.app.jobs.addJob(
      {
        type: 'file.upload',
        userId: this.workspace.userId,
        fileId: fileId,
      },
      {
        delay: ms('2 seconds'),
      }
    );
  }

  /**
   * Puts the bytes of a file on this device under another file id, from the
   * copy held here or else from the server. The new file then owes nothing to
   * the old one, which may be deleted at any time.
   *
   * Returns the size, or null when the bytes are nowhere to be had: the upload
   * never finished, or the server no longer holds the file. Throws when they
   * could not be read this time but may be another time.
   */
  public async copyContent(
    source: LocalFileNode,
    fileId: string
  ): Promise<number | null> {
    const held = await this.workspace.database
      .selectFrom('local_files')
      .select(['path', 'download_status'])
      .where('id', '=', source.id)
      .executeTakeFirst();
    const heldPath =
      held?.download_status === DownloadStatus.Completed &&
      (await this.app.fs.exists(held.path))
        ? held.path
        : null;

    if (!heldPath) {
      if (source.status !== FileStatus.Ready) return null;
      if (!this.workspace.account.server.isAvailable) {
        throw new MutationError(
          MutationErrorCode.ApiError,
          'An attachment is not on this device yet. Connect to the server and try again.'
        );
      }
    }

    // The cleanup job removes every cached file that has no row here, so the
    // row comes before the bytes.
    const path = this.buildFilePath(fileId, source.extension);
    const now = new Date().toISOString();
    await this.workspace.database
      .insertInto('local_files')
      .values({
        id: fileId,
        version: generateId(IdType.Version),
        created_at: now,
        path,
        opened_at: now,
        download_status: DownloadStatus.Downloading,
        download_progress: 0,
        download_completed_at: null,
        download_error_code: null,
        download_error_message: null,
        download_retries: 0,
      })
      .execute();
    await this.app.fs.makeDirectory(this.filesDir);

    if (heldPath) {
      await this.app.fs.copy(heldPath, path);
      return source.size;
    }

    let response: Response;
    try {
      response = await this.workspace.account.client.get(
        `v1/workspaces/${this.workspace.workspaceId}/files/${source.id}`
      );
    } catch (error) {
      if (
        error instanceof HTTPError &&
        [400, 403, 404].includes(error.response.status)
      ) {
        return null;
      }
      throw new MutationError(
        MutationErrorCode.ApiError,
        isFileUnavailable(error)
          ? 'The server cannot read an attachment right now. Please try again later.'
          : 'An attachment could not be downloaded. Check the connection and try again.'
      );
    }

    if (!response.body) return null;
    let size = 0;
    const counter = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    await response.body
      .pipeThrough(counter)
      .pipeTo(await this.app.fs.writeStream(path));
    return size;
  }

  /** Removes the bytes of a copy whose file was not created after all. */
  public async discardContent(
    fileId: string,
    extension: string
  ): Promise<void> {
    await this.app.fs.delete(this.buildFilePath(fileId, extension));
    await this.workspace.database
      .deleteFrom('local_files')
      .where('id', '=', fileId)
      .execute();
  }

  /** Marks copied bytes as complete and queues them for upload. */
  public async writeCopy(
    trx: Transaction<WorkspaceDatabaseSchema>,
    fileId: string
  ): Promise<CreatedFileCopy> {
    const now = new Date().toISOString();
    const localFile = await trx
      .updateTable('local_files')
      .set({
        download_status: DownloadStatus.Completed,
        download_progress: 100,
        download_completed_at: now,
      })
      .where('id', '=', fileId)
      .returningAll()
      .executeTakeFirstOrThrow();
    const upload = await trx
      .insertInto('uploads')
      .returningAll()
      .values({
        file_id: fileId,
        status: UploadStatus.Pending,
        retries: 0,
        created_at: now,
        progress: 0,
      })
      .executeTakeFirstOrThrow();
    return { localFile, upload };
  }

  public async publishCopy({
    localFile,
    upload,
  }: CreatedFileCopy): Promise<void> {
    const workspace = {
      workspaceId: this.workspace.workspaceId,
      userId: this.workspace.userId,
      accountId: this.workspace.accountId,
    };
    await this.app.jobs.addJob(
      {
        type: 'file.upload',
        userId: this.workspace.userId,
        fileId: localFile.id,
      },
      { delay: ms('2 seconds') }
    );
    eventBus.publish({
      type: 'local.file.created',
      workspace,
      localFile: mapLocalFile(localFile, await this.app.fs.url(localFile.path)),
    });
    eventBus.publish({
      type: 'upload.created',
      workspace,
      upload: mapUpload(upload),
    });
  }

  public async deleteFile(node: SelectNode): Promise<void> {
    const file = mapNode(node);

    if (file.type !== 'file') {
      return;
    }

    const filePath = this.buildFilePath(file.id, file.extension);
    await this.app.fs.delete(filePath);
  }

  public async getLocalFile(
    fileId: string,
    autoDownload: boolean
  ): Promise<LocalFile | null> {
    const node = await this.workspace.database
      .selectFrom('nodes')
      .selectAll()
      .where('id', '=', fileId)
      .executeTakeFirst();

    if (!node) {
      return null;
    }

    let updatedLocalFile = await this.workspace.database
      .updateTable('local_files')
      .returningAll()
      .set({
        opened_at: new Date().toISOString(),
      })
      .where('id', '=', fileId)
      .executeTakeFirst();

    if (updatedLocalFile) {
      const file = mapNode(node) as LocalFileNode;
      const path = this.buildFilePath(fileId, file.extension);
      if (
        updatedLocalFile.path !== path &&
        updatedLocalFile.download_status === DownloadStatus.Completed
      ) {
        if (
          (await this.app.fs.exists(updatedLocalFile.path)) &&
          !(await this.app.fs.exists(path))
        ) {
          await this.app.fs.copy(updatedLocalFile.path, path);
        }
        updatedLocalFile = await this.workspace.database
          .updateTable('local_files')
          .set({ path })
          .where('id', '=', fileId)
          .returningAll()
          .executeTakeFirstOrThrow();
      }
      const url = await this.app.fs.url(updatedLocalFile.path);
      if (
        autoDownload &&
        !url &&
        updatedLocalFile.download_status === DownloadStatus.Completed &&
        !(await this.app.fs.exists(path))
      ) {
        // A completed row can outlive an evicted or legacy-named cache file.
        // Claim recovery once so concurrent preview reads do not requeue it.
        const pending = await this.workspace.database
          .updateTable('local_files')
          .set({
            download_status: DownloadStatus.Pending,
            download_progress: 0,
            download_retries: 0,
            download_completed_at: null,
            download_error_code: null,
            download_error_message: null,
          })
          .where('id', '=', fileId)
          .where('download_status', '=', DownloadStatus.Completed)
          .returningAll()
          .executeTakeFirst();
        if (pending) {
          await this.app.jobs.addJob({
            type: 'local.file.download',
            userId: this.workspace.userId,
            fileId,
          });
          const localFile = mapLocalFile(pending, null);
          eventBus.publish({
            type: 'local.file.updated',
            workspace: {
              workspaceId: this.workspace.workspaceId,
              userId: this.workspace.userId,
              accountId: this.workspace.accountId,
            },
            localFile,
          });
          return localFile;
        }
        updatedLocalFile = await this.workspace.database
          .selectFrom('local_files')
          .selectAll()
          .where('id', '=', fileId)
          .executeTakeFirstOrThrow();
      }
      return mapLocalFile(updatedLocalFile, url);
    }

    if (!autoDownload) {
      return null;
    }

    const file = mapNode(node) as LocalFileNode;
    const now = new Date().toISOString();
    const createdLocalFile = await this.workspace.database
      .insertInto('local_files')
      .returningAll()
      .values({
        id: fileId,
        version: file.version,
        created_at: now,
        path: this.buildFilePath(fileId, file.extension),
        opened_at: now,
        download_status: DownloadStatus.Pending,
        download_progress: 0,
        download_completed_at: null,
        download_error_code: null,
        download_error_message: null,
        download_retries: 0,
      })
      .onConflict((oc) => oc.column('id').doNothing())
      .executeTakeFirst();

    if (!createdLocalFile) {
      return null;
    }

    await this.app.jobs.addJob({
      type: 'local.file.download',
      userId: this.workspace.userId,
      fileId: fileId,
    });

    const localFile = mapLocalFile(createdLocalFile, null);
    eventBus.publish({
      type: 'local.file.created',
      workspace: {
        workspaceId: this.workspace.workspaceId,
        userId: this.workspace.userId,
        accountId: this.workspace.accountId,
      },
      localFile: localFile,
    });

    return localFile;
  }

  public async initManualDownload(
    fileId: string,
    path: string
  ): Promise<SelectDownload | null> {
    const node = await this.workspace.database
      .selectFrom('nodes')
      .selectAll()
      .where('id', '=', fileId)
      .executeTakeFirst();

    if (!node) {
      throw new MutationError(
        MutationErrorCode.FileNotFound,
        'The file you are trying to download does not exist.'
      );
    }

    const file = mapNode(node) as LocalFileNode;
    if (file.status !== FileStatus.Ready) {
      throw new MutationError(
        MutationErrorCode.FileNotReady,
        'The file you are trying to download is not uploaded by the author yet.'
      );
    }

    const name = this.app.path.filename(path);
    const createdDownload = await this.workspace.database
      .insertInto('downloads')
      .returningAll()
      .values({
        id: generateId(IdType.Download),
        file_id: fileId,
        version: file.version,
        name: name,
        path: path,
        size: file.size,
        mime_type: file.mimeType,
        status: DownloadStatus.Pending,
        progress: 0,
        retries: 0,
        created_at: new Date().toISOString(),
      })
      .executeTakeFirst();

    if (!createdDownload) {
      return null;
    }

    await this.app.jobs.addJob({
      type: 'file.download',
      userId: this.workspace.userId,
      downloadId: createdDownload.id,
    });

    eventBus.publish({
      type: 'download.created',
      workspace: {
        workspaceId: this.workspace.workspaceId,
        userId: this.workspace.userId,
        accountId: this.workspace.accountId,
      },
      download: mapDownload(createdDownload),
    });

    return createdDownload;
  }

  private buildFilePath(id: string, extension: string): string {
    const suffix =
      extension && !extension.startsWith('.') ? '.' + extension : extension;
    return this.app.path.workspaceFile(this.workspace.userId, id, suffix);
  }

  public async cleanupFiles(): Promise<void> {
    await this.cleanDeletedFiles();
    await this.cleanUnopenedFiles();
  }

  private async cleanDeletedFiles(): Promise<void> {
    debug(`Checking deleted files for workspace ${this.workspace.workspaceId}`);

    const fsFiles = await this.app.fs.listFiles(this.filesDir);
    while (fsFiles.length > 0) {
      const batch = fsFiles.splice(0, 100);
      // Match the registered cache path, including legacy Bridge names without
      // a dotted suffix. Parsing those names as IDs deletes valid local images.
      const paths = batch.map((file) =>
        this.app.path.workspaceFile(this.workspace.userId, file, '')
      );
      const localFiles = await this.workspace.database
        .selectFrom('local_files')
        .select(['path'])
        .where('path', 'in', paths)
        .execute();

      for (const filePath of paths) {
        const localFile = localFiles.find((lf) => lf.path === filePath);
        if (localFile) {
          continue;
        }

        await this.app.fs.delete(filePath);
      }
    }
  }

  private async cleanUnopenedFiles(): Promise<void> {
    debug(
      `Cleaning unopened files for workspace ${this.workspace.workspaceId}`
    );

    const sevenDaysAgo = new Date(Date.now() - ms('7 days')).toISOString();
    const unopenedFiles = await this.workspace.database
      .deleteFrom('local_files')
      .where('opened_at', '<', sevenDaysAgo)
      .returningAll()
      .execute();

    for (const localFile of unopenedFiles) {
      await this.app.fs.delete(localFile.path);

      eventBus.publish({
        type: 'local.file.deleted',
        workspace: {
          workspaceId: this.workspace.workspaceId,
          userId: this.workspace.userId,
          accountId: this.workspace.accountId,
        },
        localFile: mapLocalFile(localFile, ''),
      });
    }
  }
}
