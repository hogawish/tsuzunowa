import { BasicIndex, createCollection } from '@tanstack/react-db';

import { Workspace } from '@colanode/client/types';
import { initialListSync } from '@colanode/ui/collections/initial-load';

export const createWorkspacesCollection = () => {
  return createCollection<Workspace, string>({
    getKey(item) {
      return item.userId;
    },
    defaultIndexType: BasicIndex,
    autoIndex: 'eager',
    sync: {
      sync: initialListSync<Workspace>({
        subject: 'your workspaces',
        critical: true,
        read: () => window.colanode.executeQuery({ type: 'workspace.list' }),
        key: (item) => item.userId,
        event: (event) => {
          if (
            event.type === 'workspace.created' ||
            event.type === 'workspace.updated' ||
            event.type === 'workspace.deleted'
          ) {
            return {
              item: { ...event.workspace, localAvailable: true },
              deleted: event.type === 'workspace.deleted',
            };
          }
        },
      }),
    },
  });
};
