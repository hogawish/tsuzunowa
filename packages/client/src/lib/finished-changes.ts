import ms from 'ms';

import { eventBus } from '@colanode/client/lib/event-bus';
import { fetchNode } from '@colanode/client/lib/utils';
import type { MutationInput, MutationResult } from '@colanode/client/mutations';
import type { AppService } from '@colanode/client/services/app-service';

type Result = MutationResult<MutationInput>;

// A tab can sleep for long before it asks.
const KEEP = ms('30 days');

/** Notes a change that was made, for a tab that did not get to hear of it. */
export const noteFinishedChange = async (
  app: AppService,
  id: string,
  result: Result
) => {
  await app.database
    .insertInto('finished_changes')
    .values({
      id,
      result: JSON.stringify(result),
      created_at: new Date().toISOString(),
    })
    .onConflict((cb) => cb.doNothing())
    .execute();
};

export const readFinishedChange = async (
  app: AppService,
  id: string
): Promise<Result | null> => {
  const row = await app.database
    .selectFrom('finished_changes')
    .select('result')
    .where('id', '=', id)
    .executeTakeFirst();
  return row ? (JSON.parse(row.result) as Result) : null;
};

export const forgetFinishedChanges = async (app: AppService) => {
  await app.database
    .deleteFrom('finished_changes')
    .where('created_at', '<', new Date(Date.now() - KEEP).toISOString())
    .execute();
};

/**
 * Tells the screens about what a change wrote. Whoever made it may have been
 * stopped before it could.
 */
export const announceChange = async (
  app: AppService,
  input: MutationInput,
  result: Result
) => {
  const workspace =
    'userId' in input && input.userId ? app.getWorkspace(input.userId) : null;
  if (!workspace) return;
  const names = { ...input, ...(result.success && result.output) } as Record<
    string,
    unknown
  >;
  const ids = new Set(
    ['nodeId', 'id', 'recordId', 'viewId', 'databaseId', 'spaceId'].map(
      (key) => names[key]
    )
  );
  for (const id of ids) {
    if (typeof id !== 'string') continue;
    const node = await fetchNode(workspace.database, id);
    if (!node) continue;
    eventBus.publish({
      type: 'node.created',
      workspace: {
        workspaceId: workspace.workspaceId,
        userId: workspace.userId,
        accountId: workspace.accountId,
      },
      node,
    });
  }
};
