import type { Transaction } from 'kysely';

import { NodeAttributes } from '@colanode/core';
import type { DatabaseSchema } from '@colanode/server/data/schema';

export type NodeCollaborator = {
  nodeId: string;
  collaboratorId: string;
  role: string;
};

export type CreateNodeInput = {
  nodeId: string;
  rootId: string;
  attributes: NodeAttributes;
  userId: string;
  workspaceId: string;
  authorize?: (trx: Transaction<DatabaseSchema>) => Promise<boolean>;
};

export type UpdateNodeInput = {
  nodeId: string;
  userId: string;
  workspaceId: string;
  updater: (attributes: NodeAttributes) => NodeAttributes | null;
};

export type ConcurrentUpdateResult<T> =
  | { type: 'success'; output: T }
  | { type: 'error'; error: string }
  | { type: 'retry' };
