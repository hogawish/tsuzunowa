import { HTTPError } from 'ky';

import { WorkspaceMutationHandlerBase } from '@colanode/client/handlers/mutations/workspace-mutation-handler-base';
import { isRefusal, parseApiError } from '@colanode/client/lib/ky';
import { readExportWithBackoff } from '@colanode/client/lib/read-export';
import { readRetryAfter } from '@colanode/client/lib/retry-after';
import type { MutationHandler } from '@colanode/client/lib/types';
import { MutationError, MutationErrorCode } from '@colanode/client/mutations';
import type {
  ManagedPageShare,
  PageShareInvitation,
  PageShareMutationInput,
  PageShareMutationOutput,
  PageShareViewer,
  SharedDatabase,
  SharedPage,
  SharedRecordView,
  SharedRecordConflict,
} from '@colanode/client/mutations/nodes/page-share';
import type {
  PageExportSnapshot,
  PageShareFolderPreview,
  KeptStaticSite,
  StaticSiteProgress,
} from '@colanode/core';

const readActions = new Set<PageShareMutationInput['action']>([
  'read',
  'read-database',
  'read-linked-database',
  'read-shared-record',
]);

export class PageShareMutationHandler
  extends WorkspaceMutationHandlerBase
  implements MutationHandler<PageShareMutationInput>
{
  async handleMutation(
    input: PageShareMutationInput
  ): Promise<PageShareMutationOutput> {
    const workspace = this.getWorkspace(input.userId);
    const client = workspace.account.client;
    const base = `v1/workspaces/${workspace.workspaceId}/page-shares`;

    try {
      if (input.action === 'list-space-references') {
        const result = await client
          .get(`${base}/space-references/${encodeURIComponent(input.spaceId)}`)
          .json<{ pages: { id: string; name: string }[] }>();
        return { action: 'list-space-references', pages: result.pages };
      }
      if (input.action === 'list-user') {
        const { pages } = await client
          .get(`${base}/by-user/${encodeURIComponent(input.viewerId)}`)
          .json<{ pages: ManagedPageShare[] }>();
        return { action: 'list-user', pages };
      }
      const path = `${base}/${encodeURIComponent(input.pageId)}`;
      switch (input.action) {
        case 'preview-folder-descendants':
          return {
            action: input.action,
            preview: await client
              .post(`${path}/folder-descendants/preview`, {
                json: { subject: input.subject },
                retry: 0,
              })
              .json<PageShareFolderPreview>(),
          };
        case 'transfer-notion':
          return {
            action: 'transfer-notion',
            result: await client
              .post(`${path}/notion`, {
                json: { token: input.token, parent: input.parent },
                retry: 0,
                timeout: false,
              })
              .json<{
                url: string | null;
                complete: boolean;
                pages: number;
                warnings: string[];
                error?: string;
              }>(),
          };
        case 'read-export': {
          const read = () =>
            client
              .get(`${path}/export`, {
                searchParams: { offset: input.offset ?? 0 },
                retry: 0,
              })
              .json<PageExportSnapshot>();
          return {
            action: 'read-export',
            snapshot: await (input.reportLimit
              ? read()
              : readExportWithBackoff(read)),
          };
        }
        case 'start-static-site': {
          const { id, ticket } = await client
            .post(`${path}/static-site`, {
              json: {
                everything: input.everything,
                maxFileSize: input.maxFileSize,
              },
              retry: 0,
            })
            .json<{ id: string; ticket: string }>();
          return {
            action: input.action,
            exportId: id,
            url: `${workspace.account.server.httpBaseUrl}/v1/static-sites/${ticket}`,
          };
        }
        case 'keep-static-site': {
          const { id } = await client
            .post(`${path}/static-site`, {
              json: {
                everything: input.everything,
                maxFileSize: input.maxFileSize,
                keep: true,
                previous: input.previous,
              },
              retry: 0,
            })
            .json<{ id: string }>();
          return { action: input.action, exportId: id };
        }
        case 'list-static-sites': {
          const { exports } = await client
            .get(`${path}/static-site`, { retry: 0 })
            .json<{ exports: KeptStaticSite[] }>();
          return { action: input.action, exports };
        }
        case 'download-static-site': {
          const { ticket } = await client
            .post(
              `${path}/static-site/${encodeURIComponent(input.exportId)}/ticket`,
              { retry: 0 }
            )
            .json<{ ticket: string }>();
          return {
            action: input.action,
            url: `${workspace.account.server.httpBaseUrl}/v1/static-sites/${ticket}`,
          };
        }
        case 'delete-static-site':
          await client.delete(
            `${path}/static-site/${encodeURIComponent(input.exportId)}`,
            { retry: 0 }
          );
          return { action: input.action };
        case 'read-static-site':
          return {
            action: input.action,
            progress: await client
              .get(
                `${path}/static-site/${encodeURIComponent(input.exportId)}`,
                { retry: 0 }
              )
              .json<StaticSiteProgress>(),
          };
        case 'read':
          return {
            action: 'read',
            page: await client.get(path).json<SharedPage>(),
          };
        case 'read-database':
          return {
            action: 'read-database',
            database: await client
              .get(`${path}/databases/${encodeURIComponent(input.databaseId)}`)
              .json<SharedDatabase>(),
          };
        case 'read-linked-database':
          return {
            action: 'read-database',
            database: await client
              .get(
                `${path}/linked-databases/${encodeURIComponent(input.blockId)}`
              )
              .json<SharedDatabase>(),
          };
        case 'list': {
          const { viewers, invitations } = await client
            .get(`${path}/viewers`)
            .json<{
              viewers: PageShareViewer[];
              invitations: PageShareInvitation[];
            }>();
          return { action: 'list', viewers, invitations };
        }
        case 'set':
          await client.put(`${path}/viewers`, {
            json: {
              viewerId: input.viewerId,
              enabled: input.enabled,
              role: input.role,
              includeFolderDescendants: input.includeFolderDescendants,
              includeEverything: input.includeEverything,
              confirmPartialSync: input.confirmPartialSync,
              previewToken: input.previewToken,
            },
          });
          return { action: 'set' };
        case 'invite': {
          const result = await client
            .post(`${path}/invitations`, {
              json: {
                email: input.email,
                role: input.role,
                direct: input.direct,
                includeEverything: input.includeEverything,
              },
            })
            .json<{ token?: string }>();
          return { action: 'invite', token: result.token };
        }
        case 'cancel-invitation':
          await client.delete(`${path}/invitations`, {
            json: { email: input.email },
          });
          return { action: 'cancel-invitation' };
        case 'edit': {
          const { revision, locked } = await client
            .put(path, {
              json: {
                revision: input.revision,
                content: input.content,
                rootId: input.rootId,
                databaseId: input.databaseId,
              },
            })
            .json<{ revision?: string; locked?: boolean }>();
          return { action: 'edit', revision, ...(locked && { locked }) };
        }
        case 'create-shared-child': {
          const { rootId, childId, kind, name } = input;
          const { id } = await client
            .put(`${path}/shared-child/${encodeURIComponent(childId)}`, {
              json: { rootId, kind, name },
              retry: 0,
            })
            .json<{ id: string }>();
          return { action: input.action, id };
        }
        case 'read-shared-record': {
          const record = await client
            .get(`${path}/shared-record`, {
              searchParams: {
                rootId: input.rootId,
                databaseId: input.databaseId,
              },
            })
            .json<SharedRecordView>();
          return { action: 'read-shared-record', record };
        }
        case 'shared-record-choices': {
          const { rootId, databaseId, fieldId, search } = input;
          const { choices } = await client
            .get(`${path}/shared-record/choices`, {
              searchParams: { rootId, databaseId, fieldId, search },
            })
            .json<{ choices: { id: string; name: string }[] }>();
          return { action: input.action, choices };
        }
        case 'edit-shared-record': {
          const { rootId, databaseId, expectedRevision, name, fields } = input;
          const { revision } = await client
            .patch(`${path}/shared-record`, {
              json: { rootId, databaseId, expectedRevision, name, fields },
              retry: 0,
            })
            .json<{ revision: string }>();
          return { action: 'edit-shared-record', revision };
        }
      }
    } catch (error) {
      if (
        input.action === 'edit-shared-record' &&
        error instanceof HTTPError &&
        error.response.status === 409
      ) {
        const { current } = (await error.response
          .clone()
          .json()
          .catch(() => ({}))) as { current?: SharedRecordConflict };
        if (current) return { action: 'edit-shared-record-conflict', current };
      }
      if (
        input.action === 'read-export' &&
        input.reportLimit &&
        error instanceof HTTPError &&
        error.response.status === 429
      )
        throw new MutationError(
          MutationErrorCode.TooManyRequests,
          'The server takes no more requests for now.',
          readRetryAfter(error.response.headers)
        );
      const apiError = await parseApiError(error);
      if (
        input.action === 'create-shared-child' &&
        error instanceof HTTPError &&
        error.response.status < 500
      )
        return { action: input.action, refused: apiError.message };
      throw new MutationError(
        readActions.has(input.action) && isRefusal(error)
          ? MutationErrorCode.SharedItemUnavailable
          : MutationErrorCode.ApiError,
        apiError.message
      );
    }
  }
}
