// Modified in the Tsuzunowa fork.
import { eq, useLiveQuery } from '@tanstack/react-db';
import type { DragEventHandler } from 'react';

import { LocalFileNode } from '@colanode/client/types';
import { formatBytes } from '@colanode/core';
import { FileIcon } from '@colanode/ui/components/files/file-icon';
import { FilePreview } from '@colanode/ui/components/files/file-preview';
import { Link } from '@colanode/ui/components/ui/link';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useAwaitsUpload } from '@colanode/ui/hooks/use-awaits-upload';
import { useFilesAhead } from '@colanode/ui/hooks/use-files-ahead';
import { canPreviewFile } from '@colanode/ui/lib/files';
import {
  imageLayoutStyle,
  isMovedFile,
  type ImageBlockLayout,
} from '@colanode/ui/lib/image-layout';
import { overThisPage } from '@colanode/ui/lib/node-modal';
import { cn } from '@colanode/ui/lib/utils';

const FileBlockDetail = ({ file }: { file: LocalFileNode }) => {
  const awaitsUpload = useAwaitsUpload(file);
  return (
    <div className="text-xs text-muted-foreground">
      {awaitsUpload === 'yes'
        ? `Contents not uploaded (${formatBytes(file.size)})`
        : file.mimeType}
    </div>
  );
};

interface FileBlockProps {
  id: string;
  imageLayout?: ImageBlockLayout;
  onLinkDragStart?: DragEventHandler<HTMLElement>;
}

export const FileBlock = ({
  id,
  imageLayout = {},
  onLinkDragStart,
}: FileBlockProps) => {
  const workspace = useWorkspace();

  const fileGetQuery = useLiveQuery(
    (q) =>
      q
        .from({ nodes: workspace.collections.nodes })
        .where(({ nodes }) => eq(nodes.id, id))
        .findOne(),
    [workspace.userId, id]
  );

  const isMissing = !fileGetQuery.isLoading && !fileGetQuery.data;
  const ahead = useFilesAhead(workspace.userId, 'id', id, isMissing);

  if (
    fileGetQuery.isLoading ||
    (isMissing && (ahead === 'asking' || ahead === 'here'))
  )
    return <span data-export-file-loading />;
  if (isMissing && ahead === 'offline')
    return (
      <span
        role="status"
        data-export-file-unavailable
        className="text-sm text-muted-foreground"
      >
        This file is not on this device yet. It will show once you are
        connected.
      </span>
    );
  if (!fileGetQuery.data || fileGetQuery.data.type !== 'file')
    return <span data-export-file-unavailable />;

  const file = fileGetQuery.data as LocalFileNode;
  const canPreview = canPreviewFile(file.subtype);
  const isImage = file.subtype === 'image';
  const sized = isImage && !!imageLayout.imageWidth;
  const moved = !isImage && isMovedFile(imageLayout);
  const position = isImage || moved ? imageLayoutStyle(imageLayout) : undefined;

  return (
    <Link
      className={position ? 'block' : undefined}
      data-export-image-id={isImage ? file.id : undefined}
      data-export-image-name={isImage ? file.name : undefined}
      data-export-image-align={imageLayout.imageAlign}
      data-export-image-width={isImage ? imageLayout.imageWidth : undefined}
      data-export-attachment-id={file.id}
      data-export-attachment-name={file.name}
      data-export-attachment-mime={file.mimeType}
      data-export-attachment-subtype={file.subtype}
      from="/workspace/$userId/$nodeId"
      to="modal/$modalNodeId"
      params={{ modalNodeId: id }}
      state={overThisPage}
      onDragStart={onLinkDragStart}
    >
      {canPreview ? (
        <div
          className={cn(
            'flex w-full cursor-pointer overflow-hidden rounded-md hover:bg-muted/50 items-center justify-center',
            sized
              ? 'min-h-10 [&_img]:h-auto [&_img]:w-full [&_img]:max-h-none'
              : 'h-72 max-h-72 max-w-lg p-2'
          )}
          style={position}
        >
          <FilePreview file={file} />
        </div>
      ) : (
        <div
          className={cn(
            'flex flex-row gap-4 items-center cursor-pointer overflow-hidden rounded-md p-2 pl-0 hover:bg-accent',
            moved ? 'w-fit max-w-full' : 'w-full'
          )}
          style={position}
        >
          <FileIcon mimeType={file.mimeType} className="size-10" />
          <div className="flex flex-col gap-1">
            <div className="text-sm font-medium">{file.name}</div>
            <FileBlockDetail file={file} />
          </div>
        </div>
      )}
    </Link>
  );
};
