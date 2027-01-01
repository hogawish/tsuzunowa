// Modified in the Tsuzunowa fork.
import AsyncLock from 'async-lock';
import { HTTPError } from 'ky';
import { sql, type Kysely, type Transaction } from 'kysely';
import ms from 'ms';

import { SelectTempFile } from '@colanode/client/databases/app';
import {
  SelectDownload,
  SelectLocalFile,
  SelectNode,
  SelectUpload,
  WorkspaceDatabaseSchema,
} from '@colanode/client/databases/workspace';
import {
  FileStorageLimits,
  STANDARD_STORAGE_LIMITS,
} from '@colanode/client/lib/browser-storage';
import { eventBus } from '@colanode/client/lib/event-bus';
import { createFileUrl } from '@colanode/client/lib/file-url';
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
  ApiErrorCode,
  FileAttributes,
  FileStatus,
  IdType,
  createDebugger,
  extractFileSubtype,
  generateId,
  formatBytes,
  type SpaceDownloadLimitsOutput,
} from '@colanode/core';

const debug = createDebugger('desktop:service:file');

export type CreatedFileCopy = {
  localFile: SelectLocalFile;
  /** Absent when there is no server to send the file to. */
  upload?: SelectUpload;
};

// A file that was just asked for once, to save it, is still being read.
const JUST_OPENED = ms('1 minute');

type StoredFile = SelectLocalFile & { unsent: boolean };

export class FileService {
  protected readonly app: AppService;
  protected readonly workspace: WorkspaceService;
  protected readonly filesDir: string;
  private downloadLimits: { spaceIds: Set<string>; readAt: number } | null =
    null;
  private readonly refusedDownloads = new Set<string>();

  /** Between a new file and the row that says it belongs here. */
  private readonly newFiles = new AsyncLock();
  /** Downloads that are shown without being stored on this device. */
  private readonly heldFiles = new Map<string, string>();
  /** Measured sizes. The bytes of a complete file do not change. */
  private readonly sizes = new Map<string, number>();

  constructor(workspace: WorkspaceService) {
    this.app = workspace.account.app;
    this.workspace = workspace;
    this.filesDir = this.workspace.paths.files;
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
      // Asked for again, because the answer to the first time was lost.
      const existing = await this.workspace.database
        .selectFrom('local_files')
        .select('id')
        .where('id', '=', fileId)
        .executeTakeFirst();
      if (existing) {
        this.scheduleUpload(fileId);
        return;
      }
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

    await this.newFiles.acquire('files', () =>
      this.storeNewFile(fileId, tempFile, parentId)
    );
  }

  private async storeNewFile(
    fileId: string,
    tempFile: SelectTempFile,
    parentId: string
  ): Promise<void> {
    // Only an id that was given can be there already, from a try that was cut
    // off. What is on its way or on the server stays as it is.
    const existing = await this.workspace.database
      .selectFrom('nodes')
      .selectAll()
      .where('id', '=', fileId)
      .executeTakeFirst();
    if (existing && !(await this.lacksContent(existing, parentId))) {
      await this.dropTempFile(tempFile);
      // The try before can have ended before it asked for the upload.
      const upload = await this.workspace.database
        .selectFrom('uploads')
        .select('status')
        .where('file_id', '=', fileId)
        .executeTakeFirst();
      if (upload?.status === UploadStatus.Pending) this.scheduleUpload(fileId);
      return;
    }

    const destinationFilePath = this.buildFilePath(fileId, tempFile.extension);
    await this.app.fs.makeDirectory(this.filesDir);
    await this.app.fs.copy(tempFile.path, destinationFilePath);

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

    const createdAt =
      existing?.created_at ??
      (
        await this.workspace.nodes.createNode({
          id: fileId,
          attributes: attributes,
          parentId: parentId,
        })
      ).created_at;

    // Together: without the upload, this is a file that may be removed.
    const { createdLocalFile, createdUpload } = await this.workspace.database
      .transaction()
      .execute(async (trx) => {
        if (existing) {
          await trx
            .deleteFrom('local_files')
            .where('id', '=', fileId)
            .execute();
          await trx
            .deleteFrom('uploads')
            .where('file_id', '=', fileId)
            .execute();
        }
        const createdLocalFile = await trx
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

        const createdUpload = await trx
          .insertInto('uploads')
          .returningAll()
          .values({
            file_id: fileId,
            status: UploadStatus.Pending,
            retries: 0,
            created_at: createdAt,
            progress: 0,
          })
          .executeTakeFirst();

        if (!createdUpload) {
          throw new MutationError(
            MutationErrorCode.FileCreateFailed,
            'Failed to create upload'
          );
        }
        return { createdLocalFile, createdUpload };
      });

    // Last, so that all of the above can be done again until then.
    await this.app.fs.delete(tempFile.path);
    await this.app.database
      .deleteFrom('temp_files')
      .where('id', '=', tempFile.id)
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

    this.scheduleUpload(fileId);
  }

  /** Removes what was only kept to send a file whose node is gone. */
  public async forgetSentFile(fileId: string): Promise<void> {
    const localFile = await this.workspace.database
      .deleteFrom('local_files')
      .where('id', '=', fileId)
      .where(({ not, exists, selectFrom }) =>
        not(exists(selectFrom('nodes').select('id').where('id', '=', fileId)))
      )
      .returningAll()
      .executeTakeFirst();
    if (!localFile) return;
    this.releaseFile(fileId);
    this.sizes.delete(localFile.path);
    await this.app.fs.delete(localFile.path);
  }

  private scheduleUpload(fileId: string) {
    void this.app.jobs.addJob(
      { type: 'file.upload', userId: this.workspace.userId, fileId },
      { delay: ms('2 seconds') }
    );
  }

  /** Whether a file was created here but its content never got on its way. */
  private async lacksContent(
    node: SelectNode,
    parentId: string
  ): Promise<boolean> {
    const file = mapNode(node);
    if (file.type !== 'file' || file.parentId !== parentId)
      throw new MutationError(
        MutationErrorCode.FileCreateFailed,
        'Something else has the id of this file.'
      );
    if (file.status === FileStatus.Ready) return false;
    const upload = await this.workspace.database
      .selectFrom('uploads')
      .select('status')
      .where('file_id', '=', node.id)
      .executeTakeFirst();
    return !upload || upload.status === UploadStatus.Failed;
  }

  private async dropTempFile(tempFile: SelectTempFile): Promise<void> {
    await this.app.fs.delete(tempFile.path);
    await this.app.database
      .deleteFrom('temp_files')
      .where('id', '=', tempFile.id)
      .execute();
  }

  /**
   * Whether this person may download a file, or null when the server cannot
   * say. This decides what the app offers. The server decides again by itself.
   */
  public async canDownload(
    fileId: string,
    fresh = false
  ): Promise<boolean | null> {
    const unknown = () => (this.refusedDownloads.has(fileId) ? false : null);
    const { client, server } = this.workspace.account;
    if (!server.isAvailable) return unknown();
    const url = `v1/workspaces/${this.workspace.workspaceId}/files`;
    const timeout = ms('5 seconds');
    try {
      const node = await fetchNode(this.workspace.database, fileId);
      // Most spaces have no limit, and one answer covers all of their files.
      const maxAge = fresh ? ms('5 seconds') : ms('1 minute');
      if (
        !this.downloadLimits ||
        Date.now() - this.downloadLimits.readAt > maxAge
      ) {
        const { spaces } = await client
          .get(`${url}/download-limits`, { timeout })
          .json<SpaceDownloadLimitsOutput>();
        this.downloadLimits = {
          spaceIds: new Set(spaces.map((space) => space.spaceId)),
          readAt: Date.now(),
        };
      }
      const canDownload =
        node && !this.downloadLimits.spaceIds.has(node.rootId)
          ? true
          : (
              await client
                .get(`${url}/${fileId}/download-permission`, { timeout })
                .json<{ canDownload: boolean }>()
            ).canDownload;
      if (canDownload) this.refusedDownloads.delete(fileId);
      else this.refusedDownloads.add(fileId);
      return canDownload;
    } catch {
      return unknown();
    }
  }

  /**
   * Puts the bytes of a file on this device under another file id, from the
   * copy held here or else from the server. The new file then owes nothing to
   * the old one, which may be deleted at any time. A copy in another space can
   * be read by other people, so it needs the permission to download.
   *
   * Returns the size, or null when the bytes are nowhere to be had: the upload
   * never finished, the server no longer holds the file, or this person may
   * not copy it. Throws when they
   * could not be read this time but may be another time.
   */
  public async copyContent(
    source: LocalFileNode,
    fileId: string,
    toOtherSpace: boolean
  ): Promise<number | null> {
    const refused = (await this.canDownload(source.id, toOtherSpace)) === false;
    if (refused && toOtherSpace) return null;
    const held = await this.workspace.database
      .selectFrom('local_files')
      .select(['path', 'download_status'])
      .where('id', '=', source.id)
      .executeTakeFirst();
    // Which files can be shown, and so copied within the space, is for the
    // server to say.
    const heldPath =
      !refused &&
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
        `v1/workspaces/${this.workspace.workspaceId}/files/${source.id}?purpose=${toOtherSpace ? 'copy' : 'copy-in-space'}`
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
    if (upload) {
      await this.app.jobs.addJob(
        {
          type: 'file.upload',
          userId: this.workspace.userId,
          fileId: localFile.id,
        },
        { delay: ms('2 seconds') }
      );
    }
    eventBus.publish({
      type: 'local.file.created',
      workspace,
      localFile: mapLocalFile(localFile, await this.app.fs.url(localFile.path)),
    });
    if (!upload) return;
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

    if (
      autoDownload &&
      updatedLocalFile?.download_status === DownloadStatus.Failed &&
      updatedLocalFile.download_error_code ===
        ApiErrorCode.FileDownloadNotAllowed
    ) {
      // The limit of the space may have changed since.
      const pending = await this.downloadAgain(fileId, DownloadStatus.Failed);
      if (pending) return pending;
    }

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
      const url = await this.getFileUrl(updatedLocalFile);
      if (
        autoDownload &&
        !url &&
        updatedLocalFile.download_status === DownloadStatus.Completed &&
        !(await this.app.fs.exists(path))
      ) {
        // A completed row can outlive an evicted or legacy-named cache file.
        // Claim recovery once so concurrent preview reads do not requeue it.
        const pending = await this.downloadAgain(
          fileId,
          DownloadStatus.Completed
        );
        if (pending) return pending;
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

  /** Queues a download again, unless its status is no longer this one. */
  private async downloadAgain(
    fileId: string,
    from: DownloadStatus
  ): Promise<LocalFile | null> {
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
      .where('download_status', '=', from)
      .returningAll()
      .executeTakeFirst();
    if (!pending) return null;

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

  protected buildFilePath(id: string, extension: string): string {
    const suffix =
      extension && !extension.startsWith('.') ? '.' + extension : extension;
    return this.workspace.paths.file(id, suffix);
  }

  /**
   * Shows a download without storing it. The browser drops the bytes with the
   * page, so a shared computer is left without them even when it is closed.
   */
  public async holdFile(file: LocalFileNode, content: Blob): Promise<void> {
    const url = await createFileUrl(
      content.slice(0, content.size, file.mimeType)
    );
    this.releaseFile(file.id);
    this.heldFiles.set(file.id, url);
  }

  private releaseFile(fileId: string): void {
    const url = this.heldFiles.get(fileId);
    this.heldFiles.delete(fileId);
    if (url?.startsWith('blob:')) URL.revokeObjectURL(url);
  }

  public async getFileUrl(
    file: Pick<SelectLocalFile, 'id' | 'path'>
  ): Promise<string | null> {
    return this.heldFiles.get(file.id) ?? (await this.app.fs.url(file.path));
  }

  /**
   * Brings the stored attachments down to the limits, the ones opened longest
   * ago first. One that is open, or that the server does not have yet, stays
   * even if that means staying over the limit.
   */
  public async cleanupFiles(
    limits: FileStorageLimits = STANDARD_STORAGE_LIMITS.files,
    isOpen: (fileId: string) => boolean = () => false
  ): Promise<void> {
    await this.cleanDeletedFiles();

    debug(`Cleaning stored files for workspace ${this.workspace.workspaceId}`);
    const now = Date.now();
    const unopened = new Date(now - ms('1 day') * limits.days).toISOString();
    const justOpened = new Date(now - JUST_OPENED).toISOString();
    const files = await this.fetchStoredFiles();

    const rest: StoredFile[] = [];
    for (const file of files) {
      const isDone =
        file.opened_at < unopened ||
        (file.download_status === DownloadStatus.Completed &&
          file.opened_at < justOpened &&
          (!limits.keep || this.heldFiles.has(file.id)));
      if (!isDone || !(await this.removeStoredFile(file, isOpen)))
        rest.push(file);
    }
    const known = new Set(rest.map(({ id }) => id));
    for (const id of [...this.heldFiles.keys()]) {
      if (!known.has(id)) this.releaseFile(id);
    }

    if (limits.bytes === null) return;
    let total = 0;
    const stored: { file: StoredFile; bytes: number }[] = [];
    for (const file of rest) {
      if (
        file.download_status !== DownloadStatus.Completed ||
        this.heldFiles.has(file.id)
      )
        continue;
      const bytes = await this.measureFile(file.path);
      total += bytes;
      stored.push({ file, bytes });
    }
    for (const { file, bytes } of stored) {
      if (total <= limits.bytes || file.opened_at >= justOpened) break;
      if (await this.removeStoredFile(file, isOpen)) total -= bytes;
    }
  }

  /**
   * Removes every attachment that can be downloaded again. Returns how many
   * stayed because the server does not have them, or because they are in use.
   */
  public async clearFiles(
    isOpen: (fileId: string) => boolean
  ): Promise<{ unsent: number; open: number }> {
    await this.cleanDeletedFiles();
    const kept = { unsent: 0, open: 0 };
    for (const file of await this.fetchStoredFiles()) {
      if (file.unsent) kept.unsent++;
      else if (
        file.download_status === DownloadStatus.Downloading ||
        !(await this.removeStoredFile(file, isOpen))
      )
        kept.open++;
    }
    return kept;
  }

  /** The files of this workspace as they are on this device. */
  public async measureFiles(): Promise<{ bytes: number; files: number }> {
    if (!(await this.app.fs.exists(this.filesDir)))
      return { bytes: 0, files: 0 };
    const names = await this.app.fs.listFiles(this.filesDir);
    let bytes = 0;
    for (const name of names) {
      const path = this.app.path.workspaceFile(this.workspace.userId, name, '');
      this.sizes.delete(path);
      bytes += await this.measureFile(path);
    }
    return { bytes, files: names.length };
  }

  private async measureFile(path: string): Promise<number> {
    const known = this.sizes.get(path);
    if (known !== undefined) return known;
    try {
      const size = await this.app.fs.size(path);
      this.sizes.set(path, size);
      return size;
    } catch {
      // The browser can drop a file on its own.
      return 0;
    }
  }

  /**
   * A file that the server does not have is only here: one whose upload did
   * not finish, whatever became of it, or whose node still waits for it.
   */
  private isUnsent() {
    return sql<boolean>`(
      exists (
        select 1 from uploads
        where uploads.file_id = local_files.id
          and uploads.status != ${UploadStatus.Completed}
      )
      or (
        local_files.download_status = ${DownloadStatus.Completed}
        and exists (
          select 1 from nodes
          where nodes.id = local_files.id
            and json_extract(nodes.attributes, '$.status') = ${FileStatus.Pending}
        )
      )
    )`;
  }

  /** Which of these files are only on this device. */
  public fetchUnsent(
    fileIds: string[],
    db: Kysely<WorkspaceDatabaseSchema> = this.workspace.database
  ): Promise<{ id: string }[]> {
    return db
      .selectFrom('local_files')
      .select('id')
      .where('id', 'in', fileIds)
      .where(this.isUnsent())
      .execute();
  }

  /** The ones opened longest ago first. */
  private async fetchStoredFiles(): Promise<StoredFile[]> {
    const files = await this.workspace.database
      .selectFrom('local_files')
      .selectAll()
      .select(this.isUnsent().as('unsent'))
      .orderBy('opened_at', 'asc')
      .orderBy('id', 'asc')
      .execute();
    return files.map((file) => ({ ...file, unsent: !!file.unsent }));
  }

  private async removeStoredFile(
    file: StoredFile,
    isOpen: (fileId: string) => boolean
  ): Promise<boolean> {
    if (file.unsent || isOpen(file.id)) return false;
    // It may have been opened or attached again since it was read.
    const removed = await this.workspace.database
      .deleteFrom('local_files')
      .where('id', '=', file.id)
      .where('opened_at', '=', file.opened_at)
      .where((eb) => eb.not(this.isUnsent()))
      .returningAll()
      .executeTakeFirst();
    if (!removed) return false;

    this.releaseFile(file.id);
    this.sizes.delete(file.path);
    await this.app.fs.delete(file.path);

    eventBus.publish({
      type: 'local.file.deleted',
      workspace: {
        workspaceId: this.workspace.workspaceId,
        userId: this.workspace.userId,
        accountId: this.workspace.accountId,
      },
      localFile: mapLocalFile(removed, ''),
    });
    return true;
  }

  private async cleanDeletedFiles(): Promise<void> {
    await this.newFiles.acquire('files', () => this.removeUnknownFiles());
  }

  private async removeUnknownFiles(): Promise<void> {
    debug(`Checking deleted files for workspace ${this.workspace.workspaceId}`);

    await this.app.fs.makeDirectory(this.filesDir);
    const fsFiles = await this.app.fs.listFiles(this.filesDir);
    while (fsFiles.length > 0) {
      const batch = fsFiles.splice(0, 100);
      // Match the registered cache path, including legacy Bridge names without
      // a dotted suffix. Parsing those names as IDs deletes valid local images.
      const paths = batch.map((file) => this.workspace.paths.file(file, ''));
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

        this.sizes.delete(filePath);
        await this.app.fs.delete(filePath);
      }
    }
  }
}
