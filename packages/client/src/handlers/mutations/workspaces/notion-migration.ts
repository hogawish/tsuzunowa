import { WorkspaceMutationHandlerBase } from '@colanode/client/handlers/mutations/workspace-mutation-handler-base';
import { parseApiError } from '@colanode/client/lib/ky';
import {
  MutationError,
  MutationErrorCode,
  type NotionMigrationInput,
  type NotionMigrationOutput,
} from '@colanode/client/mutations';
import { generateId, IdType } from '@colanode/core';

export class NotionMigrationHandler extends WorkspaceMutationHandlerBase {
  async handleMutation(
    input: NotionMigrationInput
  ): Promise<NotionMigrationOutput> {
    const workspace = this.getWorkspace(input.userId);
    const client = workspace.account.client;
    const base = `v1/workspaces/${workspace.workspaceId}/notion-migrations`;
    try {
      switch (input.action) {
        case 'sync.settings':
          return await client.get(base + '/sync/settings').json();
        case 'sync.settings.update':
          return await client
            .put(base + '/sync/settings', { json: input.settings })
            .json();
        case 'sync.target':
          return await client
            .get(base + '/sync/' + encodeURIComponent(input.databaseId))
            .json();
        case 'sync.targets':
          return await client
            .get(base + '/sync/targets', {
              searchParams: input.after ? { after: input.after } : {},
            })
            .json();
        case 'sync.storage':
          return await client
            .get(
              base +
                '/sync/' +
                encodeURIComponent(input.databaseId) +
                '/storage'
            )
            .json();
        case 'sync.link':
          return await client
            .post(base + '/sync/link', {
              json: {
                runId: input.runId,
                confirmBaselineOnly: true,
                confirmSourceDelegation: input.confirmSourceDelegation,
              },
            })
            .json();
        case 'sync.policy':
          return await client
            .patch(base + '/sync/' + encodeURIComponent(input.databaseId), {
              json: { policy: input.policy },
            })
            .json();
        case 'sync.revoke':
          return await client
            .post(
              base +
                '/sync/' +
                encodeURIComponent(input.databaseId) +
                '/revoke',
              { json: { confirm: true } }
            )
            .json();
        case 'connection.revalidate':
          return await client
            .post(
              base +
                '/connections/' +
                encodeURIComponent(input.connectionId) +
                '/revalidate'
            )
            .json();
        case 'sync.run':
          return await client
            .post(
              base + '/sync/' + encodeURIComponent(input.databaseId) + '/run',
              { json: { dryRun: input.dryRun } }
            )
            .json();
        case 'sync.unlink':
          return await client
            .delete(base + '/sync/' + encodeURIComponent(input.databaseId), {
              json: { confirm: true },
            })
            .json();
        case 'zip-log.schedule': {
          const job = await this.app.jobs.addJob({
            ...input,
            type: 'notion.zip-log',
            action: 'zip-records',
          });
          if (!job) throw new Error('Could not queue the migration record.');
          return { id: input.runId };
        }
        case 'connections':
          return await client.get(base + '/connections').json();
        case 'connection.create':
          return await client
            .post(base + '/connections', {
              json: { name: input.name, token: input.token },
            })
            .json();
        case 'connection.update':
          return await client
            .patch(
              base + '/connections/' + encodeURIComponent(input.connectionId),
              {
                json: {
                  name: input.name,
                  token: input.token,
                  enabled: input.enabled,
                },
              }
            )
            .json();
        case 'connection.delete':
          return await client
            .delete(
              base + '/connections/' + encodeURIComponent(input.connectionId),
              {
                json: { confirm: true },
              }
            )
            .json();
        case 'preview':
          return await client
            .post(base + '/preview', { json: input.input })
            .json();
        case 'source':
          return await client
            .post(base + '/source', {
              json: {
                databaseId: input.databaseId,
                connectionId: input.connectionId,
                source: input.source,
              },
            })
            .json();
        case 'runs':
          return await client
            .get(base + '/runs', {
              searchParams: {
                ...(input.databaseId && { databaseId: input.databaseId }),
                ...(input.after && { after: input.after }),
                ...(input.completedEnrich && { completedEnrich: 'true' }),
              },
            })
            .json();
        case 'run':
          return await client
            .get(base + '/runs/' + encodeURIComponent(input.runId), {
              searchParams: {
                kind: input.kind ?? 'difference',
                ...(input.after && { after: input.after }),
              },
            })
            .json();
        case 'apply':
          return await client
            .post(
              base + '/runs/' + encodeURIComponent(input.runId) + '/apply',
              {
                json: { planHash: input.planHash },
              }
            )
            .json();
        case 'pause':
        case 'resume':
          return await client
            .post(
              base +
                '/runs/' +
                encodeURIComponent(input.runId) +
                '/' +
                input.action
            )
            .json();
        case 'delete':
          return await client
            .delete(base + '/runs/' + encodeURIComponent(input.runId), {
              json: { confirm: true },
            })
            .json();
        case 'report': {
          const response = await client.get(
            base + '/runs/' + encodeURIComponent(input.runId) + '/report'
          );
          if (!response.body) throw new Error('Report stream unavailable.');
          const path = this.app.path.tempFile(
            'notion-report-' + generateId(IdType.TempFile) + '.json'
          );
          await response.body.pipeTo(await this.app.fs.writeStream(path));
          const reportUrl = await this.app.fs.url(path);
          if (!reportUrl) throw new Error('Report file unavailable.');
          return { reportUrl };
        }
        case 'zip-records':
          return await client
            .post(base + '/zip-records', {
              json: {
                databaseId: input.databaseId,
                runId: input.runId,
                entries: input.entries,
              },
            })
            .json();
      }
    } catch (cause) {
      const api = await parseApiError(cause);
      throw new MutationError(MutationErrorCode.ApiError, api.message);
    }
  }
}
