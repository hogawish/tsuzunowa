import { database } from '@colanode/server/data/database';
import { JobHandler } from '@colanode/server/jobs';
import { createLogger } from '@colanode/server/lib/logger';
import { cleanUpload } from '@colanode/server/lib/storage/upload-cleanup';

const BATCH_SIZE = 500;
const logger = createLogger('server:job:clean-workspace-data');

export type WorkspaceCleanInput = {
  type: 'workspace.clean';
  workspaceId: string;
};

declare module '@colanode/server/jobs' {
  interface JobMap {
    'workspace.clean': {
      input: WorkspaceCleanInput;
    };
  }
}

export const workspaceCleanHandler: JobHandler<WorkspaceCleanInput> = async (
  input
) => {
  logger.debug(`Cleaning workspace data for ${input.workspaceId}`);

  try {
    await deleteWorkspaceUsers(input.workspaceId);
    await deleteWorkspaceNodes(input.workspaceId, 'nodes');
    await deleteWorkspaceNodes(input.workspaceId, 'deleted_nodes');
    await database
      .deleteFrom('node_deletions')
      .where('workspace_id', '=', input.workspaceId)
      .execute();
    await deleteWorkspaceUploads(input.workspaceId);
  } catch (error) {
    logger.error(error, `Error cleaning workspace data`);
    throw error;
  }
};

const deleteWorkspaceUsers = async (workspaceId: string) => {
  let hasMore = true;

  while (hasMore) {
    const result = await database.transaction().execute((trx) =>
      trx
        .deleteFrom('users')
        .returning(['id'])
        .where(
          'id',
          'in',
          trx
            .selectFrom('users')
            .select('id')
            .where('workspace_id', '=', workspaceId)
            .limit(BATCH_SIZE)
        )
        .execute()
    );

    if (result.length === 0) {
      hasMore = false;
      break;
    }
  }
};

const deleteWorkspaceNodes = async (
  workspaceId: string,
  table: 'nodes' | 'deleted_nodes'
) => {
  let hasMore = true;

  while (hasMore) {
    const nodes = await database
      .selectFrom(table)
      .select('id')
      .where('workspace_id', '=', workspaceId)
      .limit(BATCH_SIZE)
      .execute();

    const nodeIds = nodes.map((node) => node.id);
    if (nodeIds.length === 0) {
      hasMore = false;
      break;
    }

    // delete node updates
    await database
      .deleteFrom('node_updates')
      .where('node_id', 'in', nodeIds)
      .execute();

    await database
      .deleteFrom('node_reactions')
      .where('node_id', 'in', nodeIds)
      .execute();

    await database
      .deleteFrom('node_interactions')
      .where('node_id', 'in', nodeIds)
      .execute();

    await database
      .deleteFrom('node_tombstones')
      .where('id', 'in', nodeIds)
      .execute();

    await database
      .deleteFrom('record_results')
      .where('record_id', 'in', nodeIds)
      .execute();

    await database
      .deleteFrom('result_progress')
      .where('root_id', 'in', nodeIds)
      .execute();

    await database
      .deleteFrom('node_embeddings')
      .where('node_id', 'in', nodeIds)
      .execute();

    await database
      .deleteFrom('collaborations')
      .where('node_id', 'in', nodeIds)
      .execute();

    await database
      .deleteFrom('document_embeddings')
      .where('document_id', 'in', nodeIds)
      .execute();

    await database
      .deleteFrom('document_updates')
      .where('document_id', 'in', nodeIds)
      .execute();

    await database
      .deleteFrom('document_embeddings')
      .where('document_id', 'in', nodeIds)
      .execute();

    await database
      .transaction()
      .execute((trx) =>
        trx.deleteFrom(table).where('id', 'in', nodeIds).execute()
      );
  }
};

const deleteWorkspaceUploads = async (workspaceId: string) => {
  let hasMore = true;

  while (hasMore) {
    const uploads = await database
      .selectFrom('uploads')
      .select(['file_id', 'upload_id'])
      .where('workspace_id', '=', workspaceId)
      .limit(BATCH_SIZE)
      .execute();

    if (uploads.length === 0) {
      hasMore = false;
      break;
    }

    for (const upload of uploads) await cleanUpload(upload);
  }
};
