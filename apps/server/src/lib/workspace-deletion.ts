import { eventBus } from '@colanode/server/lib/event-bus';
import { jobService } from '@colanode/server/services/job-service';

/** Removes what was in a workspace that is no longer there, and says so. */
export const cleanDeletedWorkspace = async (workspaceId: string) => {
  await jobService.addJob(
    { type: 'workspace.clean', workspaceId },
    {
      jobId: `workspace.clean.${workspaceId}`,
      attempts: 5,
      backoff: { type: 'exponential', delay: 1000 },
      delay: 1000,
    }
  );
  eventBus.publish({ type: 'workspace.deleted', workspaceId });
};
