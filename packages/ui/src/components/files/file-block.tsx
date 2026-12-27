// Modified in the Tsuzunowa fork.
import { eq, useLiveQuery } from '@tanstack/react-db';
import type { DragEventHandler } from 'react';

import { LocalFileNode } from '@colanode/client/types';
import { FileIcon } from '@colanode/ui/components/files/file-icon';
import { FilePreview } from '@colanode/ui/components/files/file-preview';
import { Link } from '@colanode/ui/components/ui/link';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { canPreviewFile } from '@colanode/ui/lib/files';
import {
  imageLayoutStyle,
  isMovedFile,
  type BlockAlignment,
  type ImageBlockLayout,
} from '@colanode/ui/lib/image-layout';
import { overThisPage } from '@colanode/ui/lib/node-modal';
import { cn } from '@colanode/ui/lib/utils';

interface FileBlockProps {
  id: string;
  imageLayout?: ImageBlockLayout;
  /** Shows a field over the image to change its alignment. */
  onImageAlignChange?: (alignment: BlockAlignment) => void;
  onLinkDragStart?: DragEventHandler<HTMLElement>;
}

export const FileBlock = ({
  id,
  imageLayout = {},
  onImageAlignChange,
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

  if (fileGetQuery.isLoading) return <span data-export-file-loading />;
  if (!fileGetQuery.data || fileGetQuery.data.type !== 'file')
    return <span data-export-file-unavailable />;

  const file = fileGetQuery.data as LocalFileNode;
  const canPreview = canPreviewFile(file.subtype);
  const isImage = file.subtype === 'image';
  const sized = isImage && !!imageLayout.imageWidth;
  const moved = !isImage && isMovedFile(imageLayout);
  const position = isImage || moved ? imageLayoutStyle(imageLayout) : undefined;

  return (
    <>
      {isImage && onImageAlignChange && (
        <div
          contentEditable={false}
          data-export-exclude
          className={cn(
            'pointer-events-none absolute inset-x-1 top-1 z-10 flex text-xs text-popover-foreground',
            imageLayout.imageAlign === 'center' && 'justify-center',
            imageLayout.imageAlign === 'right' && 'justify-end'
          )}
        >
          <label className="pointer-events-auto rounded-md border bg-popover px-2 py-1 shadow-sm">
            Image alignment
            <select
              aria-label="Image alignment"
              className="ml-1 rounded border bg-background px-1 py-0.5"
              value={imageLayout.imageAlign ?? 'left'}
              onChange={(event) =>
                onImageAlignChange(event.target.value as BlockAlignment)
              }
            >
              <option value="left">Left</option>
              <option value="center">Center</option>
              <option value="right">Right</option>
            </select>
          </label>
        </div>
      )}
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
              <div className="text-xs text-muted-foreground">
                {file.mimeType}
              </div>
            </div>
          </div>
        )}
      </Link>
    </>
  );
};
