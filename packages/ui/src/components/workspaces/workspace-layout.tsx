import { Outlet } from '@tanstack/react-router';

import { SidebarDesktop } from '@colanode/ui/components/layouts/sidebars/sidebar-desktop';
import { WorkspaceBrowseHeader } from '@colanode/ui/components/workspaces/workspace-browse';
import { ActivePageSyncProvider } from '@colanode/ui/contexts/active-page-sync';
import { useServer } from '@colanode/ui/contexts/server';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useIsMobile } from '@colanode/ui/hooks/use-is-mobile';

export const WorkspaceLayout = () => {
  const isMobile = useIsMobile();
  const { readOnDemand } = useWorkspace();
  const chatPolicy = useServer().attributes?.chatEnabled;

  if (readOnDemand) {
    return (
      <div className="flex h-full min-h-0 w-full flex-col">
        <WorkspaceBrowseHeader />
        <section
          key={String(chatPolicy)}
          className="min-h-0 flex-1 overflow-y-auto"
        >
          <Outlet />
        </section>
      </div>
    );
  }

  return (
    <ActivePageSyncProvider>
      <div className="w-full h-full flex">
        {!isMobile && <SidebarDesktop />}
        <section className="min-w-0 flex-1">
          <Outlet />
        </section>
      </div>
    </ActivePageSyncProvider>
  );
};
