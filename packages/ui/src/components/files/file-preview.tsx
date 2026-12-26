import { DownloadStatus, LocalFileNode } from '@colanode/client/types';
import { ApiErrorCode, FileStatus } from '@colanode/core';
import { FileDownloadProgress } from '@colanode/ui/components/files/file-download-progress';
import { FileNoPreview } from '@colanode/ui/components/files/file-no-preview';
import { FileNotUploaded } from '@colanode/ui/components/files/file-not-uploaded';
import { FileUnavailable } from '@colanode/ui/components/files/file-unavailable';
import { FilePreviewAudio } from '@colanode/ui/components/files/previews/file-preview-audio';
import { FilePreviewImage } from '@colanode/ui/components/files/previews/file-preview-image';
import { FilePreviewVideo } from '@colanode/ui/components/files/previews/file-preview-video';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useLiveQuery } from '@colanode/ui/hooks/use-live-query';
import { useMetadata } from '@colanode/ui/hooks/use-metadata';

interface FilePreviewProps {
  file: LocalFileNode;
}

export const FilePreview = ({ file }: FilePreviewProps) => {
  const workspace = useWorkspace();

  const isReady = file.status === FileStatus.Ready;
  const localFileQuery = useLiveQuery({
    type: 'local.file.get',
    fileId: file.id,
    userId: workspace.userId,
    autoDownload: isReady,
  });

  if (localFileQuery.isPending) {
    return null;
  }

  const localFile = localFileQuery.data;
  if (!localFile) {
    if (!isReady) {
      return <PendingFilePreview file={file} />;
    }

    return <FileNoPreview mimeType={file.mimeType} />;
  }

  if (localFile.downloadStatus !== DownloadStatus.Completed) {
    if (localFile.downloadErrorCode === ApiErrorCode.FileUnavailable) {
      return <FileUnavailable mimeType={file.mimeType} />;
    }

    return <FileDownloadProgress progress={localFile.downloadProgress} />;
  }

  if (localFile.downloadStatus === DownloadStatus.Completed && localFile.url) {
    if (file.subtype === 'image') {
      return <FilePreviewImage url={localFile.url} name={file.name} />;
    }

    if (file.subtype === 'video') {
      return <FilePreviewVideo url={localFile.url} />;
    }

    if (file.subtype === 'audio') {
      return <FilePreviewAudio url={localFile.url} name={file.name} />;
    }
  }

  return <FileNoPreview mimeType={file.mimeType} />;
};

const PendingFilePreview = ({ file }: FilePreviewProps) => {
  const { userId } = useWorkspace();
  const [rootCaughtUp] = useMetadata<boolean>(
    'sync.root',
    `${userId}.${file.rootId}`
  );
  return (
    <FileNotUploaded mimeType={file.mimeType} loading={rootCaughtUp !== true} />
  );
};
