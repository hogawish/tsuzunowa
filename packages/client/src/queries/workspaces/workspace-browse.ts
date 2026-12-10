import {
  type BrowseBoardColumns,
  type BrowseBoardPage,
  type BrowseTablePage,
  type BrowseViewList,
  richTextContentSchema,
  type WorkspaceReadMode,
} from '@colanode/core';
import { z } from 'zod/v4';

import type { BrowseDraftSummary } from '@colanode/client/types/browse-drafts';

export const browseNodeSchema = z.object({
  id: z.string(),
  kind: z.enum(['space', 'folder', 'page', 'database', 'record']),
  name: z.string().nullable(),
  canEdit: z.boolean().optional(),
  createChild: z.enum(['page', 'record']).optional(),
});

export const browseListSchema = z.object({
  items: z.array(browseNodeSchema),
  nextCursor: z.string().nullable(),
});

export const browseBodySchema = z.object({
  id: z.string(),
  kind: z.enum(['page', 'record']),
  mode: z.enum(['crdt', 'shared']),
  revision: z.string().regex(/^\d+$/).nullable(),
  content: richTextContentSchema.nullable(),
});

export type BrowseNode = z.infer<typeof browseNodeSchema>;
export type BrowseList = z.infer<typeof browseListSchema>;
export type BrowseBody = z.infer<typeof browseBodySchema>;

export type WorkspaceReadModeQueryInput = {
  type: 'workspace.read-mode';
  userId: string;
  detail?: boolean;
};

export type WorkspaceReadModeHold = 'pending-sync' | 'local-drafts';

export type WorkspaceBrowseQueryInput = {
  type: 'workspace.browse';
  userId: string;
  offline?: boolean;
} & (
  | { operation: 'list'; parentId?: string; cursor?: string }
  | { operation: 'node'; nodeId: string }
  | { operation: 'body'; nodeId: string; title: string }
  | { operation: 'drafts'; nodeId: string }
  | { operation: 'views'; databaseId: string; cursor?: string }
  | {
      operation: 'table' | 'board';
      databaseId: string;
      viewId: string;
      cursor?: string;
    }
  | {
      operation: 'board-column';
      databaseId: string;
      viewId: string;
      version: string;
      column: string | null;
      cursor?: string;
    }
);

type BrowseResult =
  | { kind: 'list'; list: BrowseList }
  | { kind: 'node'; node: BrowseNode }
  | { kind: 'body'; body: BrowseBody; pinned: boolean }
  | { kind: 'drafts'; drafts: BrowseDraftSummary[] }
  | { kind: 'views'; views: BrowseViewList }
  | { kind: 'table'; table: BrowseTablePage }
  | { kind: 'board'; board: BrowseBoardColumns }
  | { kind: 'board-column'; page: BrowseBoardPage }
  | { kind: 'view-changed' }
  | { kind: 'unsupported-view' }
  | { kind: 'table-too-large' }
  | { kind: 'denied' }
  | { kind: 'unavailable' };

declare module '@colanode/client/queries' {
  interface QueryMap {
    'workspace.read-mode': {
      input: WorkspaceReadModeQueryInput;
      output:
        | WorkspaceReadMode
        | { mode: WorkspaceReadMode; hold?: WorkspaceReadModeHold };
    };
    'workspace.browse': {
      input: WorkspaceBrowseQueryInput;
      output: BrowseResult;
    };
  }
}
