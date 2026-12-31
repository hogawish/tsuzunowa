import { BasicIndex, createCollection } from '@tanstack/react-db';

import { Workspace } from '@colanode/client/types';
import { WorkspaceStatus } from '@colanode/core';
import { initialListSync } from '@colanode/ui/collections/initial-load';

/** It is still being moved in, and may yet go away again. */
const isHidden = ({ status }: Workspace) => status === WorkspaceStatus.Moving;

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
        read: async () =>
          (
            await window.colanode.executeQuery({ type: 'workspace.list' })
          ).filter((item) => !isHidden(item)),
        key: (item) => item.userId,
        event: (event) => {
          if (
            event.type === 'workspace.created' ||
            event.type === 'workspace.updated' ||
            event.type === 'workspace.deleted'
          ) {
            return {
              item: { ...event.workspace, localAvailable: true },
              deleted:
                event.type === 'workspace.deleted' || isHidden(event.workspace),
            };
          }
        },
      }),
    },
  });
};
