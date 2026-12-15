import { FileIcon } from '@colanode/ui/components/files/file-icon';
import { SyncIndicator } from '@colanode/ui/components/ui/sync-indicator';

interface FileNotUploadedProps {
  mimeType: string;
  // True while this file's space is still being read from the server, when
  // a file that has not arrived yet looks exactly like one that was never
  // uploaded. Saying the author left it unfinished would be a guess.
  loading?: boolean;
}

export const FileNotUploaded = ({
  mimeType,
  loading = false,
}: FileNotUploadedProps) => {
  return (
    <div className="flex flex-col items-center gap-3">
      <FileIcon mimeType={mimeType} className="h-10 w-10" />
      {loading ? (
        <SyncIndicator
          kind="loading"
          message="This file has not arrived on this device yet."
        />
      ) : (
        <p className="text-sm text-muted-foreground text-center">
          The file has not been fully uploaded by the author yet.
          <br /> You will be able to preview or download it once it is fully
          uploaded.
        </p>
      )}
    </div>
  );
};
