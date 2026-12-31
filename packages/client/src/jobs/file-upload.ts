import ms from 'ms';
import { DetailedError, Upload } from 'tus-js-client';

import {
  SelectLocalFile,
  SelectUpload,
  UpdateUpload,
} from '@colanode/client/databases';
import {
  JobHandler,
  JobOutput,
  JobConcurrencyConfig,
} from '@colanode/client/jobs';
import { eventBus, mapNode, mapUpload } from '@colanode/client/lib';
import { readAddressRefusal } from '@colanode/client/lib/ky';
import { isNodeSynced } from '@colanode/client/lib/nodes';
import { readRetryAfter } from '@colanode/client/lib/retry-after';
import { hasUnsentWriting } from '@colanode/client/lib/undone-changes';
import { AccountService } from '@colanode/client/services/accounts/account-service';
import { AppService } from '@colanode/client/services/app-service';
import { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import { LocalFileNode, UploadStatus } from '@colanode/client/types';
import {
  ApiErrorCode,
  apiErrorOutputSchema,
  ApiHeader,
  build,
  calculatePercentage,
  FILE_UPLOAD_PART_SIZE,
} from '@colanode/core';

export type FileUploadInput = {
  type: 'file.upload';
  userId: string;
  fileId: string;
};

declare module '@colanode/client/jobs' {
  interface JobMap {
    'file.upload': {
      input: FileUploadInput;
    };
  }
}

const personalQuotaError = (error: unknown) => {
  if (
    !(error instanceof DetailedError) ||
    error.originalResponse?.getStatus() !== 413
  )
    return undefined;
  try {
    const parsed = apiErrorOutputSchema.safeParse(
      JSON.parse(error.originalResponse.getBody())
    );
    if (
      parsed.success &&
      (parsed.data.code === ApiErrorCode.WorkspaceMaxFileSizeExceeded ||
        parsed.data.code === ApiErrorCode.WorkspaceStorageLimitExceeded)
    )
      return parsed.data;
  } catch {
    return undefined;
  }
};

/** How long the server asks to wait before it takes this upload, if it does. */
const waitForRoom = (error: unknown): number | undefined => {
  if (!(error instanceof DetailedError)) return undefined;
  const response = error.originalResponse;
  if (response?.getStatus() !== 429) return undefined;
  try {
    const parsed = apiErrorOutputSchema.safeParse(
      JSON.parse(response.getBody())
    );
    if (parsed.data?.code !== ApiErrorCode.ServerStorageLow) return undefined;
  } catch {
    return undefined;
  }
  const after = readRetryAfter(
    new Headers({ 'retry-after': response.getHeader('Retry-After') ?? '' })
  );
  return Math.max(after ?? 0, ms('1 minute'));
};

const isRefusedHere = (error: unknown): boolean =>
  error instanceof DetailedError &&
  !!readAddressRefusal(
    error.originalResponse?.getStatus(),
    error.originalResponse?.getBody() ?? ''
  );

const isRefusedForGood = (error: unknown): boolean =>
  error instanceof DetailedError &&
  [400, 403, 404].includes(error.originalResponse?.getStatus() ?? 0);

const UPLOAD_RETRIES_LIMIT = 10;

export class FileUploadJobHandler implements JobHandler<FileUploadInput> {
  private readonly app: AppService;

  constructor(app: AppService) {
    this.app = app;
  }

  public readonly concurrency: JobConcurrencyConfig<FileUploadInput> = {
    limit: 1,
    key: (input: FileUploadInput) => `file.upload.${input.fileId}`,
  };

  public async handleJob(input: FileUploadInput): Promise<JobOutput> {
    const workspace = this.app.getWorkspace(input.userId);
    if (!workspace) {
      return {
        type: 'cancel',
      };
    }

    const account = this.app.getAccount(workspace.accountId);
    if (!account) {
      return {
        type: 'cancel',
      };
    }

    const upload = await this.fetchUpload(workspace, input.fileId);
    if (!upload) {
      return {
        type: 'cancel',
      };
    }

    const file = await this.fetchNode(workspace, upload.file_id);
    // One that was deleted is still sent where it can be restored.
    if (!file && !account.server.keepsDeleted) {
      await this.deleteUpload(workspace, upload.file_id);

      return {
        type: 'cancel',
      };
    }

    const localFile = await this.fetchLocalFile(workspace, upload.file_id);
    if (!localFile) {
      await this.deleteUpload(workspace, upload.file_id);

      return {
        type: 'cancel',
      };
    }

    if (!account.server.isAvailable) {
      return {
        type: 'retry',
        delay: ms('2 seconds'),
      };
    }

    const isOnServer = file
      ? isNodeSynced(file)
      : !(await hasUnsentWriting(workspace.database, upload.file_id, [
          'node.create',
        ]));
    if (!isOnServer) {
      return {
        type: 'retry',
        delay: ms('2 seconds'),
      };
    }

    const output = await this.performUpload(
      account,
      workspace,
      upload,
      file,
      localFile
    );
    // Nobody can see it or try it again here any more.
    if (
      output.type === 'success' &&
      !(await this.fetchNode(workspace, upload.file_id))
    ) {
      await this.forgetFile(workspace, upload.file_id);
    }
    return output;
  }

  private async forgetFile(
    workspace: WorkspaceService,
    fileId: string
  ): Promise<void> {
    await this.deleteUpload(workspace, fileId);
    await workspace.files.forgetSentFile(fileId);
  }

  private async performUpload(
    account: AccountService,
    workspace: WorkspaceService,
    upload: SelectUpload,
    file: LocalFileNode | undefined,
    localFile: SelectLocalFile
  ): Promise<JobOutput> {
    try {
      await this.updateUpload(workspace, upload.file_id, {
        status: UploadStatus.Uploading,
        started_at: new Date().toISOString(),
      });

      const updateUpload = async (values: UpdateUpload) => {
        await this.updateUpload(workspace, upload.file_id, {
          ...values,
        });
      };

      const fileStream = await this.app.fs.readStream(localFile.path);
      await new Promise<void>((resolve, reject) => {
        const tusUpload = new Upload(fileStream, {
          endpoint: `${account.server.httpBaseUrl}/v1/workspaces/${workspace.workspaceId}/files/${upload.file_id}/tus`,
          chunkSize: FILE_UPLOAD_PART_SIZE,
          retryDelays: [
            0,
            ms('3 seconds'),
            ms('5 seconds'),
            ms('10 seconds'),
            ms('20 seconds'),
          ],
          // The server has the name of one that was deleted.
          metadata: file
            ? { filename: file.name, contentType: file.mimeType }
            : {},
          headers: {
            Authorization: `Bearer ${account.token}`,
            [ApiHeader.ClientType]: this.app.meta.type,
            [ApiHeader.ClientPlatform]: this.app.meta.platform,
            [ApiHeader.ClientVersion]: build.version,
          },
          onError: function (error) {
            if (waitForRoom(error) !== undefined || isRefusedHere(error))
              return reject(error);
            updateUpload({
              status: UploadStatus.Failed,
              completed_at: new Date().toISOString(),
              progress: 0,
              error_code: 'file_upload_failed',
              error_message: error.message,
            });
            reject(error);
          },
          onProgress: function (bytesUploaded, bytesTotal) {
            const percentage = calculatePercentage(bytesUploaded, bytesTotal);
            updateUpload({
              progress: percentage,
            });
          },
          onSuccess: function () {
            updateUpload({
              status: UploadStatus.Completed,
              progress: 100,
              completed_at: new Date().toISOString(),
              error_code: null,
              error_message: null,
            });
            resolve();
          },
        });

        tusUpload.findPreviousUploads().then((previousUploads) => {
          const previousUpload = previousUploads[0];
          if (previousUpload) {
            tusUpload.resumeFromPreviousUpload(previousUpload);
          } else {
            tusUpload.start();
          }
        });
      });

      await this.updateUpload(workspace, upload.file_id, {
        status: UploadStatus.Completed,
        progress: 100,
        completed_at: new Date().toISOString(),
        error_code: null,
        error_message: null,
      });

      return {
        type: 'success',
      };
    } catch (error) {
      // It can have been deleted or restored since the upload began.
      const isGone = !(await this.fetchNode(workspace, upload.file_id));
      const quotaError = personalQuotaError(error);
      if (quotaError && !isGone) {
        await this.updateUpload(workspace, upload.file_id, {
          status: UploadStatus.Failed,
          completed_at: new Date().toISOString(),
          error_code: quotaError.code,
          error_message: quotaError.message,
        });
        return { type: 'cancel' };
      }

      const refused = isRefusedHere(error);
      if (refused) void account.server.sync().catch(() => {});
      const wait = refused ? ms('5 seconds') : waitForRoom(error);
      if (wait !== undefined) {
        // Nothing went wrong, so it does not count as a try.
        await this.updateUpload(workspace, upload.file_id, {
          status: UploadStatus.Pending,
          started_at: null,
          error_code: null,
          error_message: null,
        });
        return { type: 'retry', delay: wait };
      }

      // It was deleted forever, or it may not be sent any more.
      if (!file && isGone && isRefusedForGood(error)) {
        await this.forgetFile(workspace, upload.file_id);
        return { type: 'cancel' };
      }

      // Nobody would see that a deleted one failed, so it is not given up.
      const newRetries = upload.retries + (isGone ? 0 : 1);

      if (!isGone && newRetries >= UPLOAD_RETRIES_LIMIT) {
        await this.updateUpload(workspace, upload.file_id, {
          status: UploadStatus.Failed,
          completed_at: new Date().toISOString(),
          progress: 0,
          error_code: 'file_upload_failed',
          error_message:
            'Failed to upload file after ' + newRetries + ' retries',
        });

        return {
          type: 'cancel',
        };
      }

      await this.updateUpload(workspace, upload.file_id, {
        status: UploadStatus.Pending,
        retries: newRetries,
        started_at: new Date().toISOString(),
        error_code: null,
        error_message: null,
      });

      return {
        type: 'retry',
        delay: ms('1 minute'),
      };
    }
  }

  private async fetchUpload(
    workspace: WorkspaceService,
    fileId: string
  ): Promise<SelectUpload | undefined> {
    return workspace.database
      .selectFrom('uploads')
      .selectAll()
      .where('file_id', '=', fileId)
      .executeTakeFirst();
  }

  private async fetchNode(
    workspace: WorkspaceService,
    fileId: string
  ): Promise<LocalFileNode | undefined> {
    const node = await workspace.database
      .selectFrom('nodes')
      .selectAll()
      .where('id', '=', fileId)
      .executeTakeFirst();

    if (!node) {
      return undefined;
    }

    return mapNode(node) as LocalFileNode;
  }

  private async fetchLocalFile(
    workspace: WorkspaceService,
    fileId: string
  ): Promise<SelectLocalFile | undefined> {
    return workspace.database
      .selectFrom('local_files')
      .selectAll()
      .where('id', '=', fileId)
      .executeTakeFirst();
  }

  private async updateUpload(
    workspace: WorkspaceService,
    fileId: string,
    values: UpdateUpload
  ): Promise<void> {
    const updatedUpload = await workspace.database
      .updateTable('uploads')
      .returningAll()
      .set(values)
      .where('file_id', '=', fileId)
      .executeTakeFirst();

    if (!updatedUpload) {
      return;
    }

    eventBus.publish({
      type: 'upload.updated',
      workspace: {
        workspaceId: workspace.workspaceId,
        userId: workspace.userId,
        accountId: workspace.accountId,
      },
      upload: mapUpload(updatedUpload),
    });
  }

  private async deleteUpload(
    workspace: WorkspaceService,
    fileId: string
  ): Promise<void> {
    const deletedUpload = await workspace.database
      .deleteFrom('uploads')
      .where('file_id', '=', fileId)
      .returningAll()
      .executeTakeFirst();

    if (deletedUpload) {
      eventBus.publish({
        type: 'upload.deleted',
        workspace: {
          workspaceId: workspace.workspaceId,
          userId: workspace.userId,
          accountId: workspace.accountId,
        },
        upload: mapUpload(deletedUpload),
      });
    }
  }
}
