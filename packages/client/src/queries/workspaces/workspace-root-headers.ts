import type { WorkspaceRootHeaders } from '@colanode/core';

export type WorkspaceRootHeadersQueryInput = {
  type: 'workspace.root-headers';
  userId: string;
  cursor?: string;
};

export type WorkspaceRootHeadersResult =
  | { kind: 'headers'; page: WorkspaceRootHeaders }
  | { kind: 'denied' }
  | { kind: 'unavailable' };

declare module '@colanode/client/queries' {
  interface QueryMap {
    'workspace.root-headers': {
      input: WorkspaceRootHeadersQueryInput;
      output: WorkspaceRootHeadersResult;
    };
  }
}
