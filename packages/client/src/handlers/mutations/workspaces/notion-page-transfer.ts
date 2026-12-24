import { sql } from 'kysely';

import { WorkspaceMutationHandlerBase } from '@colanode/client/handlers/mutations/workspace-mutation-handler-base';
import { parseApiError } from '@colanode/client/lib/ky';
import {
  MutationError,
  MutationErrorCode,
  type NotionPageTransferInput,
} from '@colanode/client/mutations';
import type {
  NotionPageTransferResult,
  NotionPageTransferState,
} from '@colanode/core';

/** Online only: write credentials and page previews never enter the outbox. */
export class NotionPageTransferHandler extends WorkspaceMutationHandlerBase {
  async handleMutation(
    input: NotionPageTransferInput
  ): Promise<NotionPageTransferResult> {
    const workspace = this.getWorkspace(input.userId);
    const pending = !!(await workspace.database
      .selectFrom('mutations')
      .select('id')
      .where('type', '=', 'document.update')
      .where(sql<string>`json_extract(data, '$.documentId')`, '=', input.pageId)
      .limit(1)
      .executeTakeFirst());
    if (pending && ['preview', 'apply', 'baseline'].includes(input.action))
      throw new MutationError(
        MutationErrorCode.ApiError,
        'Sync your pending page edits before continuing.'
      );
    try {
      const request = {
        action: input.action,
        ...('input' in input ? { input: input.input } : {}),
      };
      const result = await workspace.account.client
        .post(
          `v1/workspaces/${workspace.workspaceId}/notion-pages/${encodeURIComponent(input.pageId)}`,
          { json: request, retry: 0 }
        )
        .json<NotionPageTransferResult>();
      return input.action === 'state'
        ? { ...(result as NotionPageTransferState), localPending: pending }
        : result;
    } catch (cause) {
      const api = await parseApiError(cause);
      throw new MutationError(MutationErrorCode.ApiError, api.message);
    }
  }
}
