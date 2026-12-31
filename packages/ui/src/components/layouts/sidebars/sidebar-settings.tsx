import { count, inArray, useLiveQuery } from '@tanstack/react-db';
import {
  Download,
  HardDrive,
  Info,
  LogOut,
  Palette,
  Plug,
  Settings,
  Trash2,
  Upload,
  Users,
  UsersRound,
} from 'lucide-react';

import { UploadStatus } from '@colanode/client/types';
import { SidebarHeader } from '@colanode/ui/components/layouts/sidebars/sidebar-header';
import { SidebarSettingsItem } from '@colanode/ui/components/layouts/sidebars/sidebar-settings-item';
import { Link } from '@colanode/ui/components/ui/link';
import { Separator } from '@colanode/ui/components/ui/separator';
import { useApp } from '@colanode/ui/contexts/app';
import { useHasServer } from '@colanode/ui/contexts/server';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useQuery } from '@colanode/ui/hooks/use-query';
import { useStorageTitle } from '@colanode/ui/hooks/use-storage-title';
import { serverAdministrationMenus } from '@colanode/ui/lib/server-administration';

export const SidebarSettings = () => {
  const app = useApp();
  const hasServer = useHasServer();
  const storageTitle = useStorageTitle();
  const workspace = useWorkspace();
  const serverCapability = useQuery(
    {
      type: 'agent.keys',
      operation: 'management-capability',
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
    },
    { enabled: hasServer, retry: false }
  );
  const isServerOperator =
    serverCapability.data?.operation === 'management-capability' &&
    serverCapability.data.server;

  const pendingApproval = useQuery(
    {
      type: 'account.approvals',
      accountId: workspace.accountId,
      operation: 'pending',
    },
    {
      enabled: isServerOperator,
      retry: false,
      refetchInterval: 30_000,
      gcTime: 0,
    }
  );
  const workspaceRequests = useQuery(
    {
      type: 'workspace.requests',
      accountId: workspace.accountId,
      list: 'waiting',
    },
    {
      enabled: isServerOperator,
      retry: false,
      refetchInterval: 30_000,
      gcTime: 0,
    }
  );
  const approvalCount =
    (pendingApproval.data?.operation === 'pending'
      ? pendingApproval.data.page.count
      : 0) + (workspaceRequests.data?.waiting ?? 0);

  const pendingUploadsQuery = useLiveQuery(
    (q) =>
      q
        .from({ uploads: workspace.collections.uploads })
        .where(({ uploads }) =>
          inArray(uploads.status, [
            UploadStatus.Pending,
            UploadStatus.Uploading,
          ])
        )
        .select(({ uploads }) => ({
          count: count(uploads.fileId),
        }))
        .findOne(),
    [workspace.userId]
  );

  const pendingUploads = pendingUploadsQuery.data?.count ?? 0;

  return (
    <div className="flex flex-col gap-4 h-full px-2 group/sidebar">
      <div className="flex w-full min-w-0 flex-col gap-1">
        <SidebarHeader title="Workspace settings" />
        <Link from="/workspace/$userId" to="settings">
          {({ isActive }) => (
            <SidebarSettingsItem
              title="General"
              icon={Settings}
              isActive={isActive}
            />
          )}
        </Link>

        {!hasServer && (
          <Link from="/workspace/$userId" to="trash">
            {({ isActive }) => (
              <SidebarSettingsItem
                title="Trash"
                icon={Trash2}
                isActive={isActive}
              />
            )}
          </Link>
        )}
        {hasServer && (
          <>
            <Link from="/workspace/$userId" to="users">
              {({ isActive }) => (
                <SidebarSettingsItem
                  title="Users"
                  icon={Users}
                  isActive={isActive}
                />
              )}
            </Link>
            {(workspace.role === 'owner' || workspace.role === 'admin') && (
              <Link from="/workspace/$userId" to="groups">
                {({ isActive }) => (
                  <SidebarSettingsItem
                    title="Groups"
                    icon={UsersRound}
                    isActive={isActive}
                  />
                )}
              </Link>
            )}
            <Link from="/workspace/$userId" to="uploads">
              {({ isActive }) => (
                <SidebarSettingsItem
                  title="Uploads"
                  icon={Upload}
                  isActive={isActive}
                  unreadBadge={{
                    count: pendingUploads,
                    unread: pendingUploads > 0,
                    maxCount: 20,
                    className: 'bg-blue-500',
                  }}
                />
              )}
            </Link>
            {app.type === 'desktop' && (
              <Link from="/workspace/$userId" to="downloads">
                {({ isActive }) => (
                  <SidebarSettingsItem
                    title="Downloads"
                    icon={Download}
                    isActive={isActive}
                  />
                )}
              </Link>
            )}
          </>
        )}
      </div>
      {hasServer && (
        <div className="flex w-full min-w-0 flex-col gap-1">
          <SidebarHeader title="Account settings" />
          <Link from="/workspace/$userId" to="account">
            {({ isActive }) => (
              <SidebarSettingsItem
                title="General"
                icon={Settings}
                isActive={isActive}
              />
            )}
          </Link>
        </div>
      )}
      {isServerOperator && (
        <div className="flex w-full min-w-0 flex-col gap-1">
          <SidebarHeader title="Server administration" />
          {serverAdministrationMenus.map(({ section, title, icon }) => (
            <Link
              key={section}
              from="/workspace/$userId"
              to="server-administration/$section"
              params={{ section }}
            >
              {({ isActive }) => (
                <SidebarSettingsItem
                  title={title}
                  unreadBadge={
                    section === 'accounts'
                      ? {
                          count: approvalCount,
                          unread: approvalCount > 0,
                          maxCount: 99,
                          className: 'bg-red-500',
                        }
                      : undefined
                  }
                  icon={icon}
                  isActive={isActive}
                />
              )}
            </Link>
          ))}
        </div>
      )}
      <div className="flex w-full min-w-0 flex-col gap-1">
        <SidebarHeader title="App settings" />
        {hasServer && (
          <Link from="/workspace/$userId" to="integrations">
            {({ isActive }) => (
              <SidebarSettingsItem
                title="Integrations"
                icon={Plug}
                isActive={isActive}
              />
            )}
          </Link>
        )}
        <Link from="/workspace/$userId" to="appearance">
          {({ isActive }) => (
            <SidebarSettingsItem
              title="Appearance"
              icon={Palette}
              isActive={isActive}
            />
          )}
        </Link>
        {hasServer && (
          <Link from="/workspace/$userId" to="storage">
            {({ isActive }) => (
              <SidebarSettingsItem
                title={storageTitle}
                icon={HardDrive}
                isActive={isActive}
              />
            )}
          </Link>
        )}
        <Link from="/workspace/$userId" to="info">
          {({ isActive }) => (
            <SidebarSettingsItem title="Info" icon={Info} isActive={isActive} />
          )}
        </Link>
      </div>
      {hasServer && (
        <div className="flex w-full min-w-0 flex-col gap-1">
          <Separator className="my-2" />
          <Link from="/workspace/$userId" to="logout">
            {({ isActive }) => (
              <SidebarSettingsItem
                title="Logout"
                icon={LogOut}
                isActive={isActive}
              />
            )}
          </Link>
        </div>
      )}
    </div>
  );
};
