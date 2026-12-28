import { useMutation } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { toast } from 'sonner';

import { LocalFolderNode } from '@colanode/client/types';
import { generateId, IdType } from '@colanode/core';
import {
  FolderForm,
  FolderFormValues,
} from '@colanode/ui/components/folders/folder-form';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@colanode/ui/components/ui/dialog';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { callerReportsUnsaved } from '@colanode/ui/lib/nodes';

interface FolderCreateDialogProps {
  spaceId: string;
  /** Where to make it, if not at the top of the Space. */
  parentId?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export const FolderCreateDialog = ({
  spaceId,
  parentId = spaceId,
  open,
  onOpenChange,
}: FolderCreateDialogProps) => {
  const workspace = useWorkspace();
  const navigate = useNavigate({ from: '/workspace/$userId' });
  const { mutate, isPending } = useMutation({
    mutationFn: async (values: FolderFormValues) => {
      const folderId = generateId(IdType.Folder);
      const nodes = workspace.collections.nodes;

      const folder: LocalFolderNode = {
        id: folderId,
        type: 'folder',
        name: values.name,
        avatar: values.avatar,
        parentId,
        rootId: spaceId,
        createdAt: new Date().toISOString(),
        createdBy: workspace.userId,
        updatedAt: null,
        updatedBy: null,
        localRevision: '0',
        serverRevision: '0',
      };

      // Until it is saved the dialog stays, with what was typed into it.
      await nodes.insert(folder, { metadata: callerReportsUnsaved }).isPersisted
        .promise;
      return folder;
    },
    onSuccess: (folder) => {
      navigate({
        to: '$nodeId',
        params: {
          nodeId: folder.id,
        },
      });
      onOpenChange(false);
    },
    onError: (error) => {
      toast.error(error.message);
    },
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Create folder</DialogTitle>
          <DialogDescription>
            Create a new folder to organize your pages
          </DialogDescription>
        </DialogHeader>
        <FolderForm
          id={generateId(IdType.Folder)}
          values={{
            name: '',
          }}
          submitText="Create"
          onCancel={() => {
            onOpenChange(false);
          }}
          onSubmit={(values) => {
            if (!isPending) mutate(values);
          }}
        />
      </DialogContent>
    </Dialog>
  );
};
