import type { QueryHandler } from '@colanode/client/lib/types';
import type {
  AccessMonitorQueryInput,
  AccessMonitorQueryOutput,
} from '@colanode/client/queries';
import type { AppService } from '@colanode/client/services/app-service';
import type {
  AccessAttention,
  AccessHistoryPage,
  AccessItem,
  AccessItemReport,
  AccessPerson,
  AccessPersonReport,
  AccessWorkspace,
} from '@colanode/core';

export class AccessMonitorQueryHandler implements QueryHandler<AccessMonitorQueryInput> {
  constructor(private readonly app: AppService) {}
  async checkForChanges() {
    return { hasChanges: false };
  }
  async handleQuery(
    input: AccessMonitorQueryInput
  ): Promise<AccessMonitorQueryOutput> {
    const account = this.app.getAccount(input.accountId);
    if (!account) throw new Error('Sign in first.');
    if (!input.administration && !input.workspaceId)
      throw new Error('Choose a workspace.');
    const base = input.administration
      ? 'v1/accounts/server-administration/access'
      : `v1/workspaces/${encodeURIComponent(input.workspaceId!)}/access`;
    const request = (
      path: string,
      params: Record<string, string | undefined>
    ) =>
      account.client.get(`${base}/${path}`, {
        retry: 0,
        // These two go through everyone in the workspace.
        timeout: ['attention', 'export'].includes(input.operation)
          ? 60_000
          : 15_000,
        searchParams: Object.fromEntries(
          Object.entries({
            workspaceId: input.administration ? input.workspaceId : undefined,
            ...params,
          }).filter((entry): entry is [string, string] => !!entry[1])
        ),
      });
    const read = <T>(
      path: string,
      params: Record<string, string | undefined> = {}
    ) => request(path, params).json<T>();

    switch (input.operation) {
      case 'workspaces':
        return {
          operation: 'workspaces',
          ...(await read<{ workspaces: AccessWorkspace[] }>('workspaces')),
        };
      case 'people':
        return {
          operation: 'people',
          ...(await read<{ people: AccessPerson[] }>('people')),
        };
      case 'person':
        return {
          operation: 'person',
          report: await read<AccessPersonReport>(
            `people/${encodeURIComponent(input.userId)}`
          ),
        };
      case 'items':
        return {
          operation: 'items',
          ...(await read<{ items: AccessItem[] }>('items')),
        };
      case 'item':
        return {
          operation: 'item',
          report: await read<AccessItemReport>(
            `items/${encodeURIComponent(input.nodeId)}`
          ),
        };
      case 'attention':
        return {
          operation: 'attention',
          report: await read<AccessAttention>('attention'),
        };
      case 'history':
        return {
          operation: 'history',
          page: await read<AccessHistoryPage>('history', {
            kind: input.kind,
            before: input.before,
          }),
        };
      case 'export':
        return {
          operation: 'export',
          csv: await request(`export/${input.report}`, {
            kind: input.report === 'history' ? input.kind : undefined,
          }).text(),
        };
    }
  }
}
