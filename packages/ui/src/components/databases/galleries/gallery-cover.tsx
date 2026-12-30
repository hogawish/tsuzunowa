import { eq, useLiveQuery } from '@tanstack/react-db';
import { useEffect, useState } from 'react';

import { createFileUrl } from '@colanode/client/lib';
import type { LocalFileNode, LocalRecordNode } from '@colanode/client/types';
import { FileStatus, compareString } from '@colanode/core';
import { useRecord } from '@colanode/ui/contexts/record';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useFilesAhead } from '@colanode/ui/hooks/use-files-ahead';

export const GalleryCover = ({
  record,
  mode,
  size,
  aspect,
  active = true,
}: {
  record: LocalRecordNode;
  mode: 'none' | 'first-image' | 'page-cover';
  size: 'small' | 'medium' | 'large';
  aspect: 'contain' | 'cover';
  active?: boolean;
}) => {
  if (mode === 'none') return null;
  return (
    <div
      className={`relative w-full overflow-hidden bg-muted ${size === 'small' ? 'h-24' : size === 'large' ? 'h-56' : 'h-40'}`}
    >
      {active ? (
        <GalleryCoverQuery
          record={record}
          mode={mode}
          size={size}
          aspect={aspect}
        />
      ) : null}
    </div>
  );
};

const GalleryCoverQuery = ({
  record,
  mode,
  size,
  aspect,
}: {
  record: LocalRecordNode;
  mode: 'first-image' | 'page-cover';
  size: 'small' | 'medium' | 'large';
  aspect: 'contain' | 'cover';
}) => {
  const workspace = useWorkspace();
  const recordContext = useRecord();
  useFilesAhead(workspace.userId, 'parent', record.id);
  // Only mounted cards run this query. No record document is opened to find a preview.
  const files = useLiveQuery(
    (q) =>
      q
        .from({ nodes: workspace.collections.nodes })
        .where(({ nodes }) => eq(nodes.type, 'file'))
        .where(({ nodes }) => eq(nodes.parentId, record.id)),
    [workspace.userId, record.id]
  );
  const images = ((files.data ?? []) as LocalFileNode[])
    .filter(
      (file) => file.subtype === 'image' && file.status === FileStatus.Ready
    )
    .sort(
      (a, b) =>
        compareString(a.index ?? a.createdAt, b.index ?? b.createdAt) ||
        compareString(a.id, b.id)
    );
  const selected =
    mode === 'page-cover'
      ? images.find((file) => file.id === record.coverFileId)
      : mode === 'first-image'
        ? images[0]
        : undefined;
  return (
    <>
      {selected ? (
        <GalleryCoverImage file={selected} size={size} aspect={aspect} />
      ) : null}
      {mode === 'page-cover' && recordContext.canEdit && (
        <select
          aria-label={`Cover image for ${record.name || 'Unnamed'}`}
          className="absolute bottom-2 left-2 z-10 max-w-[calc(100%-1rem)] rounded border bg-background p-1 text-xs"
          value={selected?.id ?? ''}
          onChange={(event) => {
            const coverFileId = event.target.value || undefined;
            workspace.collections.nodes.update(record.id, (draft) => {
              if (draft.type === 'record') draft.coverFileId = coverFileId;
            });
          }}
        >
          <option value="">No cover</option>
          {images.map((image) => (
            <option key={image.id} value={image.id}>
              {image.name}
            </option>
          ))}
        </select>
      )}
    </>
  );
};

const GalleryCoverImage = ({
  file,
  size,
  aspect,
}: {
  file: LocalFileNode;
  size: 'small' | 'medium' | 'large';
  aspect: 'contain' | 'cover';
}) => {
  const { userId } = useWorkspace();
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    let objectUrl: string | undefined;
    setUrl(null);
    const load = async () => {
      const request = await window.colanode.executeQuery({
        type: 'file.download.request.get',
        id: file.id,
        purpose: 'view',
        userId,
      });
      if (!request) return;
      const response = await fetch(request.url, {
        headers: request.headers,
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!response.ok || controller.signal.aborted) return;
      const blob = await response.blob();
      if (controller.signal.aborted) return;
      // A picture the server does not name arrives as plain data.
      if (
        blob.type &&
        blob.type !== 'application/octet-stream' &&
        !blob.type.startsWith('image/')
      )
        return;
      const created = await createFileUrl(blob, file.mimeType);
      if (controller.signal.aborted) {
        URL.revokeObjectURL(created);
        return;
      }
      objectUrl = created;
      setUrl(created);
    };
    void load().catch(() => {});
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [file.id, file.version, file.mimeType, userId]);
  return (
    <div
      className={`w-full overflow-hidden bg-muted ${size === 'small' ? 'h-24' : size === 'large' ? 'h-56' : 'h-40'}`}
    >
      {url && (
        <img
          src={url}
          alt=""
          data-export-file-id={file.id}
          data-export-image-name={file.name}
          loading="lazy"
          onError={() => {
            URL.revokeObjectURL(url);
            setUrl(null);
          }}
          className={`h-full w-full ${aspect === 'contain' ? 'object-contain' : 'object-cover'}`}
        />
      )}
    </div>
  );
};
