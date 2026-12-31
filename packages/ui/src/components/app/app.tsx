import { QueryClientProvider } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { DndProvider } from 'react-dnd';
import { toast } from 'sonner';

import { AppType } from '@colanode/client/types';
import { AppProvider } from '@colanode/ui/components/app/app-provider';
import { Toaster } from '@colanode/ui/components/ui/sonner';
import { TooltipProvider } from '@colanode/ui/components/ui/tooltip';
import { useConnectionWake } from '@colanode/ui/hooks/use-connection-wake';
import { HTML5Backend } from '@colanode/ui/lib/dnd-backend';
import { buildQueryClient, connectQueryClient } from '@colanode/ui/lib/query';

interface AppProps {
  type: AppType;
}

export const App = ({ type }: AppProps) => {
  const [queryClient] = useState(buildQueryClient);

  useEffect(() => connectQueryClient(queryClient), [queryClient]);
  useConnectionWake();

  useEffect(() => {
    const subscription = window.eventBus.subscribe((event) => {
      if (event.type === 'sync.blocked') {
        toast.error(`Synchronization paused in ${event.workspaceName}`, {
          id: event.streamId,
          description: 'Reconnect or reopen the app to retry.',
          duration: Infinity,
        });
      } else if (event.type === 'sync.blocked.cleared') {
        toast.dismiss(event.streamId);
      } else if (event.type === 'workspace.created' && event.invitedBy) {
        // Stays until closed, as the person may not be looking right now.
        toast.info(`You joined ${event.workspace.name}`, {
          id: `joined-${event.workspace.userId}`,
          description: `Invited by ${event.invitedBy}. Switch workspaces from the menu at the top of the sidebar.`,
          duration: Infinity,
          closeButton: true,
        });
      }
    });
    return () => window.eventBus.unsubscribe(subscription);
  }, []);

  return (
    <QueryClientProvider client={queryClient}>
      <DndProvider backend={HTML5Backend}>
        <TooltipProvider>
          <AppProvider type={type} />
        </TooltipProvider>
        <Toaster />
      </DndProvider>
    </QueryClientProvider>
  );
};
