import type { SelectWorkspace } from '@colanode/client/databases/app';
import { eventBus } from '@colanode/client/lib/event-bus';
import { mapWorkspace } from '@colanode/client/lib/mappers';
import type { AppService } from '@colanode/client/services/app-service';
import type { WorkspaceOutput } from '@colanode/core';

/**
 * Opens a workspace on this device that the server has just made. Returns
 * undefined when it is here already.
 */
export const addWorkspaceToDevice = async (
  app: AppService,
  output: WorkspaceOutput
): Promise<SelectWorkspace | undefined> => {
  // An account sync that is still waiting does not know this workspace.
  app.accountSessions.confirmWorkspace(output.user.id);
  const created = await app.database
    .insertInto('workspaces')
    .returningAll()
    .values({
      user_id: output.user.id,
      workspace_id: output.id,
      account_id: output.user.accountId,
      name: output.name,
      description: output.description,
      avatar: output.avatar,
      role: output.user.role,
      max_file_size: output.maxFileSize,
      created_at: new Date().toISOString(),
      status: output.status,
      kind: output.kind,
    })
    .onConflict((cb) => cb.doNothing())
    .executeTakeFirst();
  if (!created) return undefined;
  await app.initWorkspace(created);
  eventBus.publish({
    type: 'workspace.created',
    workspace: mapWorkspace(created),
  });
  return created;
};
