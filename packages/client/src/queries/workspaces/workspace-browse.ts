import { z } from 'zod/v4';

import { richTextContentSchema } from '@colanode/core';

export const browseNodeSchema = z.object({
  id: z.string(),
  kind: z.enum(['space', 'folder', 'page', 'database', 'record']),
  name: z.string().nullable(),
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
  offlineAllowed: z.boolean().optional(),
  folderShareOnly: z.literal(true).optional(),
});

export type BrowseNode = z.infer<typeof browseNodeSchema>;
export type BrowseList = z.infer<typeof browseListSchema>;
export type BrowseBody = z.infer<typeof browseBodySchema>;

export type WorkspaceReadModeQueryInput = {
  type: 'workspace.read-mode';
  userId: string;
};

export type WorkspaceBrowseQueryInput = {
  type: 'workspace.browse';
  userId: string;
  offline?: boolean;
  // Cache key for the displayed policy. Authorization always uses the server.
  serverChatEnabled?: boolean;
} & (
  | { operation: 'list'; parentId?: string; cursor?: string }
  | { operation: 'node'; nodeId: string }
  | { operation: 'body'; nodeId: string; title: string }
);

type BrowseResult =
  | { kind: 'list'; list: BrowseList }
  | { kind: 'node'; node: BrowseNode }
  | { kind: 'body'; body: BrowseBody; pinned: boolean }
  | { kind: 'denied' }
  | { kind: 'unavailable' };

declare module '@colanode/client/queries' {
  interface QueryMap {
    'workspace.read-mode': {
      input: WorkspaceReadModeQueryInput;
      output: 'on-demand' | 'full';
    };
    'workspace.browse': {
      input: WorkspaceBrowseQueryInput;
      output: BrowseResult;
    };
  }
}
