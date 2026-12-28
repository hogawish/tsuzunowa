import { Check, ChevronDown } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';

import {
  findWorkspaceRoleChangeDenial,
  getWorkspaceRoleName,
  type WorkspaceRole,
  workspaceRoleTexts,
} from '@colanode/core';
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
import { MemberSpaceAdminWarning } from '@colanode/ui/components/workspaces/space-admin-warning';
import { WorkspaceUserReturnDialog } from '@colanode/ui/components/workspaces/workspace-user-return-dialog';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useMutation } from '@colanode/ui/hooks/use-mutation';

const workspaceRoles = Object.keys(workspaceRoleTexts) as WorkspaceRole[];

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
  const [confirming, setConfirming] = useState<'owner' | 'none' | null>(null);
  const [returning, setReturning] = useState<WorkspaceRole | null>(null);
  const workspace = useWorkspace();
  const { mutate, isPending } = useMutation();

  const choices = workspaceRoles.filter(
    (role) =>
      role !== value &&
      !findWorkspaceRoleChangeDenial({
        actor: { userId: workspace.userId, role: workspace.role },
        target: { userId, role: value },
        role,
        kind: workspace.kind,
      })
  );

  if (!canEdit || choices.length === 0) {
    return (
      <p className="p-1 text-sm text-muted-foreground">
        {getWorkspaceRoleName(value)}
      </p>
    );
  }

  const name =
    confirming || returning
      ? (workspace.collections.users.get(userId)?.name ?? 'this user')
      : '';

  const updateRole = (role: WorkspaceRole, restoreAccess = false) => {
    mutate({
      input: {
        type: 'user.role.update',
        userId: workspace.userId,
        targetUserId: userId,
        role,
        ...(restoreAccess ? { restoreAccess } : {}),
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
          {getWorkspaceRoleName(value)}
          {isPending ? (
            <Spinner className="ml-2 size-4 text-muted-foreground" />
          ) : (
            <ChevronDown className="ml-2 size-4 text-muted-foreground" />
          )}
        </p>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-56">
        {workspaceRoles
          .filter((role) => role === value || choices.includes(role))
          .map((role) => (
            <DropdownMenuItem
              key={role}
              onSelect={() => {
                if (isPending) {
                  return;
                }

                if (role === value) {
                  return;
                }

                if (value === 'none') {
                  setReturning(role);
                  return;
                }

                if (role === 'owner' || role === 'none') {
                  setConfirming(role);
                  return;
                }

                updateRole(role);
              }}
            >
              <div className="flex w-full flex-row items-center justify-between">
                <div className="flex flex-1 w-full flex-col">
                  <p className="mb-1 text-sm font-medium leading-none">
                    {workspaceRoleTexts[role].name}
                  </p>
                  <p className="text-sm text-muted-foreground">
                    {workspaceRoleTexts[role].description}
                  </p>
                </div>
                {value === role && <Check className="size-4" />}
              </div>
            </DropdownMenuItem>
          ))}
      </DropdownMenuContent>
      {returning && (
        <WorkspaceUserReturnDialog
          userId={workspace.userId}
          targetUserId={userId}
          name={name}
          roleName={getWorkspaceRoleName(returning)}
          onCancel={() => setReturning(null)}
          onConfirm={(restoreAccess) => updateRole(returning, restoreAccess)}
        />
      )}
      {confirming && (
        <AlertDialog open onOpenChange={() => setConfirming(null)}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {confirming === 'owner'
                  ? `Make ${name} an owner of the workspace?`
                  : `Remove ${name} from the workspace?`}
              </AlertDialogTitle>
              <AlertDialogDescription asChild>
                <div className="space-y-2">
                  <p>
                    {confirming === 'owner'
                      ? 'They will be able to change the workspace settings, choose owners and admins, change your role, and delete the workspace. You stay an owner.'
                      : 'They lose access to this workspace right away. To let them back in, choose another role for them here.'}
                  </p>
                  {confirming === 'none' && (
                    <MemberSpaceAdminWarning
                      userId={workspace.userId}
                      targetUserId={userId}
                    />
                  )}
                </div>
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction onClick={() => updateRole(confirming)}>
                {confirming === 'owner' ? 'Make owner' : 'Remove access'}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </DropdownMenu>
  );
};
