import { eq, useLiveQuery } from '@tanstack/react-db';
import { useNavigate } from '@tanstack/react-router';
import { Check, Laptop, Plus } from 'lucide-react';
import { useEffect, useState } from 'react';

import { collections } from '@colanode/ui/collections';
import { Avatar } from '@colanode/ui/components/avatars/avatar';
import { DeviceWorkspaces } from '@colanode/ui/components/libraries/device-workspace-mark';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@colanode/ui/components/ui/dropdown-menu';
import { UnreadBadge } from '@colanode/ui/components/ui/unread-badge';
import { useRadar } from '@colanode/ui/contexts/radar';
import { useHasServer } from '@colanode/ui/contexts/server';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

const BUTTON =
  'flex w-full items-center justify-center relative cursor-pointer outline-none mt-2';

export const SidebarMenuHeader = () => {
  const workspace = useWorkspace();
  const radar = useRadar();
  const hasServer = useHasServer();
  const navigate = useNavigate();

  const [open, setOpen] = useState(false);
  // Around it is an app with a list of its own, which has this one in it.
  const shell = window.tsuzunowaShell;
  useEffect(() => shell?.hasButton(), [shell]);

  const workspacesQuery = useLiveQuery(
    (q) =>
      q
        .from({ workspaces: collections.workspaces })
        .where(({ workspaces }) =>
          eq(workspaces.accountId, workspace.accountId)
        ),
    [workspace.accountId]
  );

  const workspaces = workspacesQuery.data;
  const currentWorkspace = workspaces.find(
    (w) => w.userId === workspace.userId
  );
  const otherWorkspaces = workspaces.filter(
    (w) => w.userId !== workspace.userId
  );
  const otherWorkspaceStates = otherWorkspaces.map((w) =>
    radar.getWorkspaceState(w.userId)
  );
  const unreadCount = otherWorkspaceStates.reduce(
    (acc, curr) => acc + curr.state.unreadCount,
    0
  );
  const hasUnread = otherWorkspaceStates.some((w) => w.state.hasUnread);

  if (!currentWorkspace) {
    return null;
  }

  const face = (
    <>
      <Avatar
        id={currentWorkspace.workspaceId}
        avatar={currentWorkspace.avatar}
        name={currentWorkspace.name}
        className="size-10 rounded-lg shadow-md"
      />
      <UnreadBadge
        count={unreadCount}
        unread={hasUnread}
        className="absolute -top-1 right-0"
      />
    </>
  );
  if (shell)
    return (
      <button
        className={BUTTON}
        aria-haspopup="menu"
        onClick={({ currentTarget }) => {
          const { right, top } = currentTarget.getBoundingClientRect();
          shell.openList({ x: right + 4, y: top });
        }}
      >
        {face}
      </button>
    );

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <button className={BUTTON}>{face}</button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        className="min-w-80 rounded-lg"
        align="start"
        side="right"
        sideOffset={4}
      >
        <DropdownMenuLabel className="mb-1">
          {hasServer ? 'Workspaces' : <DeviceWorkspaces />}
        </DropdownMenuLabel>
        {workspaces.map((workspaceItem) => {
          const workspaceUnreadState = radar.getWorkspaceState(
            workspaceItem.userId
          );
          return (
            <DropdownMenuItem
              key={workspaceItem.userId}
              className="p-0 cursor-pointer"
              onClick={() => {
                navigate({
                  to: '/workspace/$userId',
                  params: {
                    userId: workspaceItem.userId,
                  },
                });
              }}
            >
              <div className="w-full flex items-center gap-2 px-1 py-1.5 text-left text-sm">
                <Avatar
                  className="h-8 w-8 rounded-lg"
                  id={workspaceItem.workspaceId}
                  name={workspaceItem.name}
                  avatar={workspaceItem.avatar}
                />
                <p className="flex-1 text-left text-sm leading-tight truncate font-normal">
                  {workspaceItem.name}
                </p>
                {workspaceItem.userId === workspace.userId ? (
                  <Check className="size-4" />
                ) : (
                  <UnreadBadge
                    count={workspaceUnreadState.state.unreadCount}
                    unread={workspaceUnreadState.state.hasUnread}
                  />
                )}
              </div>
            </DropdownMenuItem>
          );
        })}
        <DropdownMenuSeparator className="my-1" />
        <DropdownMenuItem
          className="gap-2 p-2 text-muted-foreground hover:text-foreground cursor-pointer"
          onClick={() => {
            if (hasServer) navigate({ to: '/create' });
            else void window.colanode.library?.leave();
          }}
        >
          {hasServer ? (
            <Plus className="size-4" />
          ) : (
            <Laptop className="size-4" />
          )}
          <p className="font-medium">
            {hasServer ? 'Create workspace' : 'All workspaces'}
          </p>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
};
