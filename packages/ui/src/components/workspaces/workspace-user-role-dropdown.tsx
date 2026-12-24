import { Check, ChevronDown } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import { WorkspaceRole } from '@colanode/core';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@colanode/ui/components/ui/alert-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@colanode/ui/components/ui/dropdown-menu';
import { Spinner } from '@colanode/ui/components/ui/spinner';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useMutation } from '@colanode/ui/hooks/use-mutation';

interface WorkspaceRoleItem {
  name: string;
  value: WorkspaceRole;
  description: string;
  enabled: boolean;
}

export const workspaceRoles: WorkspaceRoleItem[] = [
  {
    name: 'Owner',
    value: 'owner',
    description: 'Full access',
    enabled: true,
  },
  {
    name: 'Admin',
    value: 'admin',
    description: 'Administration access',
    enabled: true,
  },
  {
    name: 'Collaborator',
    value: 'collaborator',
    description: 'Can contribute in content',
    enabled: true,
  },
  {
    name: 'Guest',
    value: 'guest',
    description: 'Can view content',
    enabled: true,
  },
  {
    name: 'No access',
    value: 'none',
    description: 'No access to workspace',
    enabled: true,
  },
];

interface WorkspaceUserRoleDropdownProps {
  userId: string;
  value: WorkspaceRole;
  canEdit: boolean;
}

export const WorkspaceUserRoleDropdown = ({
  userId,
  value,
  canEdit,
}: WorkspaceUserRoleDropdownProps) => {
  const [confirmRemoval, setConfirmRemoval] = useState(false);
  const workspace = useWorkspace();
  const { mutate, isPending } = useMutation();
  const currentRole = workspaceRoles.find((role) => role.value === value);

  if (!canEdit) {
    return (
      <p className="p-1 text-sm text-muted-foreground">{currentRole?.name}</p>
    );
  }

  const updateRole = (role: WorkspaceRole) => {
    mutate({
      input: {
        type: 'user.role.update',
        userId: workspace.userId,
        targetUserId: userId,
        role,
      },
      onError(error) {
        toast.error(error.message);
      },
    });
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <p className="flex cursor-pointer flex-row items-center p-1 text-sm text-muted-foreground hover:bg-accent">
          {currentRole?.name}
          {isPending ? (
            <Spinner className="ml-2 size-4 text-muted-foreground" />
          ) : (
            <ChevronDown className="ml-2 size-4 text-muted-foreground" />
          )}
        </p>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-56">
        {workspaceRoles
          .filter((role) => role.enabled)
          .map((role) => (
            <DropdownMenuItem
              key={role.value}
              onSelect={() => {
                if (isPending) {
                  return;
                }

                if (role.value === value) {
                  return;
                }

                if (role.value === 'none') {
                  setConfirmRemoval(true);
                  return;
                }

                updateRole(role.value);
              }}
            >
              <div className="flex w-full flex-row items-center justify-between">
                <div className="flex flex-1 w-full flex-col">
                  <p className="mb-1 text-sm font-medium leading-none">
                    {role.name}
                  </p>
                  <p className="text-sm text-muted-foreground">
                    {role.description}
                  </p>
                </div>
                {value === role.value && <Check className="size-4" />}
              </div>
            </DropdownMenuItem>
          ))}
      </DropdownMenuContent>
      {confirmRemoval && (
        <AlertDialog open onOpenChange={setConfirmRemoval}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                Remove{' '}
                {workspace.collections.users.get(userId)?.name ?? 'this user'}{' '}
                from the workspace?
              </AlertDialogTitle>
              <AlertDialogDescription>
                They lose access to this workspace right away. To let them back
                in, choose another role for them here.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction onClick={() => updateRole('none')}>
                Remove access
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </DropdownMenu>
  );
};
