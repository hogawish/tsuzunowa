import { createContext, useContext } from 'react';

import {
  DatabaseNameFieldAttributes,
  FieldAttributes,
  NodeRole,
} from '@colanode/core';
import type { SharedRows } from '@colanode/ui/lib/shared-rows';

interface DatabaseContext {
  id: string;
  name: string;
  nameField: DatabaseNameFieldAttributes | null | undefined;
  fields: FieldAttributes[];
  canEdit: boolean;
  isLocked: boolean;
  canCreateRecord: boolean;
  role: NodeRole;
  shared?: boolean;
  partialShare?: {
    rootId: string;
    canEdit: boolean;
    reload: () => void;
    saved: SharedRows['saved'];
    stored: SharedRows['stored'];
  };
  rootId: string;
  toggleLock: () => void;
}

export const DatabaseContext = createContext<DatabaseContext>(
  {} as DatabaseContext
);

export const useDatabase = () => useContext(DatabaseContext);
