import { FileIcon } from '@colanode/ui/components/files/file-icon';

interface FileUnavailableProps {
  mimeType: string;
}

/** The server has the file but cannot read it at the moment. */
export const FileUnavailable = ({ mimeType }: FileUnavailableProps) => {
  return (
    <div className="flex flex-col items-center gap-3">
      <FileIcon mimeType={mimeType} className="h-10 w-10" />
      <p className="text-sm text-muted-foreground text-center">
        This file cannot be opened right now.
        <br /> It will open here once the server can read it again.
      </p>
    </div>
  );
};
