import { z } from 'zod/v4';

import {
  SynchronizerInput,
  SynchronizerMap,
} from '@colanode/core/synchronizers';

export const socketInitOutputSchema = z.object({
  id: z.string(),
  chatEnabled: z.boolean().optional(),
});

export type SocketInitOutput = z.infer<typeof socketInitOutputSchema>;

export type SynchronizerInputMessage = {
  type: 'synchronizer.input';
  id: string;
  userId: string;
  input: SynchronizerInput;
  cursor: string;
  /** Opt in to empty completion frames for node updates. */
  notifyCaughtUp?: true;
  chatEnabled?: boolean;
};

// These feeds omit conversation rows when chat is disabled. The users feed
// and deletion markers keep the same meaning under both policies.
export const isChatScopedSync = ({ type }: SynchronizerInput): boolean =>
  type !== 'users' && type !== 'node.tombstones';

export type SynchronizerOutputMessage<TInput extends SynchronizerInput> = {
  type: 'synchronizer.output';
  userId: string;
  id: string;
  items: {
    cursor: string;
    data: SynchronizerMap[TInput['type']]['data'];
  }[];
};

export type AccountUpdatedMessage = {
  type: 'account.updated';
  accountId: string;
};

export type WorkspaceUpdatedMessage = {
  type: 'workspace.updated';
  workspaceId: string;
};

export type WorkspaceWatchMessage = {
  type: 'workspace.watch';
  userId: string;
};

export type WorkspaceDeletedMessage = {
  type: 'workspace.deleted';
  accountId: string;
};

export type UserCreatedMessage = {
  type: 'user.created';
  accountId: string;
  workspaceId: string;
  userId: string;
};

export type UserUpdatedMessage = {
  type: 'user.updated';
  accountId: string;
  userId: string;
};

export type Message =
  | AccountUpdatedMessage
  | WorkspaceUpdatedMessage
  | WorkspaceWatchMessage
  | WorkspaceDeletedMessage
  | UserCreatedMessage
  | UserUpdatedMessage
  | SynchronizerInputMessage
  | { type: 'synchronizer.cancel'; id: string; userId: string }
  | SynchronizerOutputMessage<SynchronizerInput>;
