import { Outlet } from '@tanstack/react-router';

import type { WorkspaceReadModeHold } from '@colanode/client/queries';
import { SidebarDesktop } from '@colanode/ui/components/layouts/sidebars/sidebar-desktop';
import { WorkspaceBrowseHeader } from '@colanode/ui/components/workspaces/workspace-browse';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useIsMobile } from '@colanode/ui/hooks/use-is-mobile';

export const WorkspaceLayout = ({
  readModeHold,
}: {
  readModeHold?: WorkspaceReadModeHold | null;
}) => {
  const { readOnDemand = false } = useWorkspace();
  const modeNotice =
    readModeHold === 'pending-sync'
      ? 'This workspace has local changes or uploads waiting to sync. After they finish, close all tabs and open the app again to use on-demand reading.'
      : readModeHold === 'local-drafts'
        ? 'This workspace has saved local drafts. Finish or discard them, then close all tabs and open the app again to use full sync.'
        : null;
  return modeNotice ? (
    <div className="flex h-full min-h-0 w-full flex-col">
      <p role="status" className="shrink-0 border-b px-4 py-2 text-sm">
        {modeNotice}
      </p>
      <div className="min-h-0 flex-1">
        <WorkspaceModeLayout readOnDemand={readOnDemand} />
      </div>
    </div>
  ) : (
    <WorkspaceModeLayout readOnDemand={readOnDemand} />
  );
};

const WorkspaceModeLayout = ({ readOnDemand }: { readOnDemand: boolean }) => {
  const isMobile = useIsMobile();

  if (readOnDemand) {
    return (
      <div className="flex h-full min-h-0 w-full flex-col">
        <WorkspaceBrowseHeader />
        <section className="min-h-0 flex-1 overflow-y-auto">
          <Outlet />
        </section>
      </div>
    );
  }

  return (
    <div className="w-full h-full flex">
      {!isMobile && <SidebarDesktop />}
      <section className="min-w-0 flex-1">
        <Outlet />
      </section>
    </div>
  );
};
