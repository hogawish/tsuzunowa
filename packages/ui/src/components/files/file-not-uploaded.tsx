import { formatBytes } from '@colanode/core';
import { FileIcon } from '@colanode/ui/components/files/file-icon';
import { SyncIndicator } from '@colanode/ui/components/ui/sync-indicator';

interface FileNotUploadedProps {
  mimeType: string;
  name?: string;
  size?: number;
  // True while this file's space is still being read from the server, when
  // a file that has not arrived yet looks exactly like one that was never
  // uploaded. Saying its contents are missing would be a guess.
  loading?: boolean;
}

export const FileNotUploaded = ({
  mimeType,
  name,
  size,
  loading = false,
}: FileNotUploadedProps) => {
  return (
    <div className="flex flex-col items-center gap-3">
      <FileIcon mimeType={mimeType} className="h-10 w-10" />
      {name && (
        <p className="max-w-full break-words text-center text-sm font-medium">
          {name}
        </p>
      )}
      {loading ? (
        <SyncIndicator
          kind="loading"
          message="This file has not arrived on this device yet."
        />
      ) : (
        <p className="text-sm text-muted-foreground text-center">
          The contents of this file have not been uploaded
          {size !== undefined && ` (${formatBytes(size)})`}.
          <br /> You can open or download it here once they are.
        </p>
      )}
    </div>
  );
};
