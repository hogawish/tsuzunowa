import { createContext, useEffect, useState } from 'react';
import { useInView } from 'react-intersection-observer';

import { createFileUrl } from '@colanode/client/lib';
import type { SharedFile } from '@colanode/client/mutations';
import { FileIcon } from '@colanode/ui/components/files/file-icon';
import { FileSaveButton } from '@colanode/ui/components/files/file-save-button';
import { FilePreviewAudio } from '@colanode/ui/components/files/previews/file-preview-audio';
import { FilePreviewImage } from '@colanode/ui/components/files/previews/file-preview-image';
import { FilePreviewVideo } from '@colanode/ui/components/files/previews/file-preview-video';
import { Button } from '@colanode/ui/components/ui/button';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import {
  imageLayoutStyle,
  isMovedFile,
  type ImageBlockLayout,
} from '@colanode/ui/lib/image-layout';
import { cn } from '@colanode/ui/lib/utils';

export const SharedFilesContext = createContext<ReadonlyMap<
  string,
  SharedFile
> | null>(null);

export const SharedFileBlock = ({
  file,
  imageLayout = {},
}: {
  file: SharedFile;
  imageLayout?: ImageBlockLayout;
}) => {
  const { userId } = useWorkspace();
  const [playableRequested, setPlayableRequested] = useState(false);
  const [preview, setPreview] = useState<string | null | undefined>(undefined);
  const [isUnavailable, setIsUnavailable] = useState(false);
  const { ref, inView } = useInView({
    triggerOnce: true,
    rootMargin: '200px',
    fallbackInView: true,
  });
  const isImage = file.subtype === 'image';
  const sized = isImage && !!imageLayout.imageWidth;
  const moved = isMovedFile(imageLayout);
  const position = isImage || moved ? imageLayoutStyle(imageLayout) : undefined;
  const isPlayable = file.subtype === 'audio' || file.subtype === 'video';
  const load = (isImage && inView) || (isPlayable && playableRequested);

  useEffect(() => {
    if (!load) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    setPreview(undefined);
    setIsUnavailable(false);

    const fetchPreview = async () => {
      const request = await window.colanode.executeQuery({
        type: 'file.download.request.get',
        id: file.id,
        purpose: 'view',
        userId,
      });
      if (!request) throw new Error('File is unavailable.');
      const response = await fetch(request.url, {
        headers: request.headers,
        cache: 'no-store',
        signal: controller.signal,
      });
      if (response.status === 503 && !controller.signal.aborted)
        setIsUnavailable(true);
      if (!response.ok) throw new Error('File is unavailable.');
      const blob = await response.blob();
      if (controller.signal.aborted) return;
      const url = await createFileUrl(blob, file.mimeType);
      if (controller.signal.aborted) {
        URL.revokeObjectURL(url);
        return;
      }
      objectUrl = url;
      setPreview(url);
    };
    void fetchPreview().catch(() => {
      if (!controller.signal.aborted) setPreview(null);
    });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [file.id, file.mimeType, userId, load]);

  return (
    <div
      ref={ref}
      data-document-block={file.id}
      className="my-1 w-full"
      data-export-image-id={isImage ? file.id : undefined}
      data-export-image-name={isImage ? file.name : undefined}
      data-export-image-align={imageLayout.imageAlign}
      data-export-image-width={isImage ? imageLayout.imageWidth : undefined}
      data-export-refused={
        file.canDownload === undefined ? undefined : !file.canDownload
      }
      data-export-attachment-id={file.id}
      data-export-attachment-name={file.name}
      data-export-attachment-mime={file.mimeType}
      data-export-attachment-subtype={file.subtype}
    >
      {(isImage || (isPlayable && playableRequested)) && (
        <div
          className={cn(
            'flex items-center justify-center overflow-hidden rounded-md',
            sized
              ? 'min-h-10 [&_img]:h-auto [&_img]:w-full [&_img]:max-h-none'
              : 'h-72 max-w-lg p-2'
          )}
          style={position}
        >
          {preview ? (
            isImage ? (
              <FilePreviewImage url={preview} name={file.name} />
            ) : file.subtype === 'video' ? (
              <FilePreviewVideo url={preview} />
            ) : (
              <FilePreviewAudio url={preview} name={file.name} />
            )
          ) : (
            <p className="text-sm text-muted-foreground">
              {preview !== null
                ? 'Loading preview…'
                : isUnavailable
                  ? 'This file cannot be opened right now. Please try again later.'
                  : 'Preview unavailable'}
            </p>
          )}
        </div>
      )}
      <div
        className={cn(
          'flex items-center gap-2',
          moved ? 'w-fit max-w-[min(100%,32rem)]' : 'max-w-lg'
        )}
        style={
          moved
            ? imageLayoutStyle({ imageAlign: imageLayout.imageAlign })
            : undefined
        }
      >
        {!isImage && (
          <FileIcon
            mimeType={file.mimeType ?? ''}
            className="size-8 shrink-0"
          />
        )}
        <span className="min-w-0 flex-1 truncate text-sm">{file.name}</span>
        {isPlayable && !playableRequested && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => setPlayableRequested(true)}
          >
            Preview
          </Button>
        )}
        <FileSaveButton file={file} remoteOnly canDownload={file.canDownload} />
      </div>
    </div>
  );
};
