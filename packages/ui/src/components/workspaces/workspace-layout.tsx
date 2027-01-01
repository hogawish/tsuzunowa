import { Outlet } from '@tanstack/react-router';

import { SidebarDesktop } from '@colanode/ui/components/layouts/sidebars/sidebar-desktop';
import { NodeMoveReviewDialog } from '@colanode/ui/components/nodes/node-move-review-dialog';
import {
  LibraryMoves,
  NoLibraryMoves,
} from '@colanode/ui/components/pages/library-moves';
import { SyncStatusBar } from '@colanode/ui/components/ui/sync-status';
import { WorkspaceBrowseHeader } from '@colanode/ui/components/workspaces/workspace-browse';
import { WorkspaceSyncStatus } from '@colanode/ui/components/workspaces/workspace-sync-status';
import { ActiveNodePathProvider } from '@colanode/ui/contexts/active-node-path';
import { ActivePageSyncProvider } from '@colanode/ui/contexts/active-page-sync';
import { useApp } from '@colanode/ui/contexts/app';
import { useServer } from '@colanode/ui/contexts/server';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useIsMobile } from '@colanode/ui/hooks/use-is-mobile';
import { useSyncBlocked } from '@colanode/ui/hooks/use-not-up-to-date';

export const WorkspaceLayout = () => {
  const isMobile = useIsMobile();
  const { readOnDemand, userId } = useWorkspace();
  const chatPolicy = useServer().attributes?.chatEnabled;
  const isWeb = useApp().type === 'web';
  // The other apps have no bar until there is something to say.
  const isBlocked = useSyncBlocked(userId);

  if (readOnDemand) {
    return (
      <ActivePageSyncProvider key={userId}>
        <div className="flex h-full min-h-0 w-full flex-col">
          <WorkspaceBrowseHeader />
          <section
            key={String(chatPolicy)}
            className="min-h-0 flex-1 overflow-y-auto"
          >
            <Outlet />
          </section>
        </div>
        <NodeMoveReviewDialog />
        <NoLibraryMoves />
      </ActivePageSyncProvider>
    );
  }

  return (
    <ActivePageSyncProvider key={userId}>
      <ActiveNodePathProvider>
        <div className="w-full h-full flex">
          {!isMobile && <SidebarDesktop />}
          <div className="flex min-w-0 flex-1 flex-col">
            {(isWeb || isBlocked) && (
              <SyncStatusBar>
                <WorkspaceSyncStatus />
              </SyncStatusBar>
            )}
            <section className="min-h-0 flex-1">
              <Outlet />
            </section>
          </div>
        </div>
        <NodeMoveReviewDialog />
        <LibraryMoves />
      </ActiveNodePathProvider>
    </ActivePageSyncProvider>
  );
};
