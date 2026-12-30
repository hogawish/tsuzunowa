import { WorkspaceQueryHandlerBase } from '@colanode/client/handlers/queries/workspace-query-handler-base';
import { ChangeCheckResult, QueryHandler } from '@colanode/client/lib/types';
import {
  FileDownloadPermissionGetQueryInput,
  FileDownloadPermissionGetQueryOutput,
} from '@colanode/client/queries/files/file-download-permission-get';

export class FileDownloadPermissionGetQueryHandler
  extends WorkspaceQueryHandlerBase
  implements QueryHandler<FileDownloadPermissionGetQueryInput>
{
  public async handleQuery(
    input: FileDownloadPermissionGetQueryInput
  ): Promise<FileDownloadPermissionGetQueryOutput> {
    const workspace = this.getWorkspace(input.userId);
    return workspace.files.canDownload(input.fileId, input.fresh);
  }

  public async checkForChanges(): Promise<
    ChangeCheckResult<FileDownloadPermissionGetQueryInput>
  > {
    return { hasChanges: false };
  }
}
