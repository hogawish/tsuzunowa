import type {
  AccessAttention,
  AccessChangeKind,
  AccessHistoryPage,
  AccessItem,
  AccessItemReport,
  AccessPerson,
  AccessPersonReport,
  AccessWorkspace,
} from '@colanode/core';

type Report =
  | { operation: 'workspaces' }
  | { operation: 'people' }
  | { operation: 'person'; userId: string }
  | { operation: 'items' }
  | { operation: 'item'; nodeId: string }
  | { operation: 'attention' }
  | { operation: 'history'; kind?: AccessChangeKind; before?: string }
  | {
      operation: 'export';
      report: 'access' | 'attention' | 'history';
      kind?: AccessChangeKind;
    };

/**
 * `administration` reads as a server operator, for the whole server or for the
 * named workspace. Otherwise the reader administers the named workspace.
 */
export type AccessMonitorQueryInput = {
  type: 'access.monitor';
  accountId: string;
  administration: boolean;
  workspaceId?: string;
} & Report;

export type AccessMonitorQueryOutput =
  | { operation: 'workspaces'; workspaces: AccessWorkspace[] }
  | { operation: 'people'; people: AccessPerson[] }
  | { operation: 'person'; report: AccessPersonReport }
  | { operation: 'items'; items: AccessItem[] }
  | { operation: 'item'; report: AccessItemReport }
  | { operation: 'attention'; report: AccessAttention }
  | { operation: 'history'; page: AccessHistoryPage }
  | { operation: 'export'; csv: string };

declare module '@colanode/client/queries' {
  interface QueryMap {
    'access.monitor': {
      input: AccessMonitorQueryInput;
      output: AccessMonitorQueryOutput;
    };
  }
}
