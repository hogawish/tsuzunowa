import type {
  NotionPageTransferApi,
  NotionPageTransferRequest,
  NotionPageTransferResult,
} from '@colanode/core';

/** No shared cache: a dialog belongs to exactly one account and page. */
export function createNotionPageTransferApi(
  userId: string,
  pageId: string
): NotionPageTransferApi {
  const request = async <T extends NotionPageTransferResult>(
    input: NotionPageTransferRequest
  ): Promise<T> => {
    const result = await window.colanode.executeMutation({
      type: 'notion.page-transfer',
      userId,
      pageId,
      ...input,
    });
    if (!result.success) throw new Error(result.error.message);
    return result.output as T;
  };
  return {
    state: () => request({ action: 'state' }),
    closePending: (input) => request({ action: 'close-pending', input }),
    link: (input) => request({ action: 'link', input }),
    compare: () => request({ action: 'compare' }),
    pair: (input) => request({ action: 'pair', input }),
    baseline: (input) => request({ action: 'baseline', input }),
    approvePush: (input) => request({ action: 'approve-push', input }),
    preview: (input) => request({ action: 'preview', input }),
    apply: (input) => request({ action: 'apply', input }),
    operation: (operationId) =>
      request({ action: 'operation', input: { operationId } }),
    reconcile: (input) => request({ action: 'reconcile', input }),
  };
}
