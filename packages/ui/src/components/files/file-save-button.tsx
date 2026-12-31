import { useNavigate } from '@tanstack/react-router';
import { Download } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import { LocalFileNode } from '@colanode/client/types';
import { Button } from '@colanode/ui/components/ui/button';
import { Spinner } from '@colanode/ui/components/ui/spinner';
import { useApp } from '@colanode/ui/contexts/app';
import { useHasServer } from '@colanode/ui/contexts/server';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useCanDownload } from '@colanode/ui/hooks/use-can-download';
import { useMutation } from '@colanode/ui/hooks/use-mutation';
import {
  DownloadRefusedError,
  isDownloadRefused,
} from '@colanode/ui/lib/download-refused';

interface FileSaveButtonProps {
  file: Pick<LocalFileNode, 'id' | 'name'> &
    Partial<Pick<LocalFileNode, 'rootId'>>;
  remoteOnly?: boolean;
  /** Given by a shared page. Otherwise the server is asked. */
  canDownload?: boolean;
}

export const FileSaveButton = ({
  file,
  remoteOnly = false,
  canDownload,
}: FileSaveButtonProps) => {
  const app = useApp();
  const workspace = useWorkspace();
  const hasServer = useHasServer();
  const mutation = useMutation();
  const navigate = useNavigate({ from: '/workspace/$userId' });
  const [isSaving, setIsSaving] = useState(false);
  const [refused, setRefused] = useState(false);
  const answer = useCanDownload(file, !remoteOnly);

  const handleDownloadDesktop = async () => {
    const path = await window.colanode.showFileSaveDialog({
      name: file.name,
    });

    if (!path) {
      return;
    }

    mutation.mutate({
      input: {
        type: 'file.download',
        userId: workspace.userId,
        fileId: file.id,
        path,
      },
      onSuccess: () => {
        if (!hasServer) {
          toast.success('File saved');
          return;
        }
        navigate({
          to: 'downloads',
        });
      },
      onError: () => {
        toast.error('Failed to save file');
      },
    });
  };

  const handleDownloadWeb = async () => {
    setIsSaving(true);

    try {
      const localFile = remoteOnly
        ? null
        : await window.colanode.executeQuery({
            type: 'local.file.get',
            fileId: file.id,
            userId: workspace.userId,
          });

      if (localFile && localFile.url) {
        // the file is already downloaded locally, so we can just trigger a download
        const link = document.createElement('a');
        link.href = localFile.url;
        link.download = file.name;
        link.style.display = 'none';
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        return;
      }

      // the file is not downloaded locally, so we need to download it
      const request = await window.colanode.executeQuery({
        type: 'file.download.request.get',
        id: file.id,
        purpose: 'save',
        userId: workspace.userId,
      });

      if (!request) {
        toast.error('Failed to save file');
        return;
      }

      const response = await fetch(request.url, {
        method: 'GET',
        headers: request.headers,
        cache: remoteOnly ? 'no-store' : 'default',
      });

      if (await isDownloadRefused(response)) {
        refuse();
        return;
      }

      if (!response.ok) {
        toast.error(
          response.status === 503
            ? 'This file cannot be opened right now. Please try again later.'
            : 'Failed to save file'
        );
        return;
      }

      const downloadBlob = await response.blob();
      const downloadBlobUrl = URL.createObjectURL(downloadBlob);

      const link = document.createElement('a');
      link.href = downloadBlobUrl;
      link.download = file.name;
      link.style.display = 'none';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);

      if (downloadBlobUrl) {
        URL.revokeObjectURL(downloadBlobUrl);
      }
    } catch {
      toast.error('Failed to save file');
    } finally {
      setIsSaving(false);
    }
  };

  const refuse = () => {
    setRefused(true);
    toast.error(new DownloadRefusedError().message);
  };

  const handleDownload = async () => {
    // The limit may have changed since the file was opened, and a file that is
    // already on this device is saved without reading it from the server.
    if (!remoteOnly) {
      setIsSaving(true);
      const allowed = await window.colanode
        .executeQuery({
          type: 'file.download.permission.get',
          fileId: file.id,
          userId: workspace.userId,
          fresh: true,
        })
        .catch(() => null);
      setIsSaving(false);
      if (allowed === false) {
        refuse();
        return;
      }
    }

    if (remoteOnly) {
      handleDownloadWeb();
    } else if (app.type === 'desktop') {
      handleDownloadDesktop();
    } else if (app.type === 'web') {
      handleDownloadWeb();
    }
  };

  if (refused || (remoteOnly ? canDownload : answer) === false) return null;

  return (
    <Button
      variant="outline"
      onClick={handleDownload}
      disabled={mutation.isPending || isSaving}
    >
      {isSaving ? (
        <Spinner className="size-4" />
      ) : (
        <Download className="size-4" />
      )}
      Save
    </Button>
  );
};
