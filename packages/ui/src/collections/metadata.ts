import { BasicIndex, createCollection } from '@tanstack/react-db';

import { Metadata } from '@colanode/client/types';
import { initialListSync } from '@colanode/ui/collections/initial-load';

export const buildMetadataKey = (namespace: string, key: string) => {
  return `${namespace}.${key}`;
};

export const createMetadataCollection = () => {
  return createCollection<Metadata, string>({
    getKey(item) {
      return buildMetadataKey(item.namespace, item.key);
    },
    defaultIndexType: BasicIndex,
    autoIndex: 'eager',
    sync: {
      sync: initialListSync<Metadata>({
        subject: 'your settings',
        critical: true,
        read: () => window.colanode.executeQuery({ type: 'metadata.list' }),
        key: (item) => buildMetadataKey(item.namespace, item.key),
        event: (event) => {
          if (
            event.type === 'metadata.updated' ||
            event.type === 'metadata.deleted'
          ) {
            return {
              item: event.metadata,
              deleted: event.type === 'metadata.deleted',
            };
          }
        },
      }),
    },
    onInsert: async ({ transaction }) => {
      const metadata = transaction.mutations[0].modified;
      return await window.colanode.executeMutation({
        type: 'metadata.update',
        namespace: metadata.namespace,
        key: metadata.key,
        value: metadata.value,
      });
    },
    onUpdate: async ({ transaction }) => {
      return await Promise.all(
        transaction.mutations.map(async (mutation) => {
          const { original, changes } = mutation;
          if (!(`key` in original)) {
            throw new Error(`Original todo not found for update`);
          }

          if (!changes.value) {
            return;
          }

          return await window.colanode.executeMutation({
            type: 'metadata.update',
            namespace: original.namespace,
            key: original.key,
            value: changes.value,
          });
        })
      );
    },
    onDelete: async ({ transaction }) => {
      return await Promise.all(
        transaction.mutations.map(async (mutation) => {
          const { original } = mutation;
          if (!(`key` in original)) {
            throw new Error(`Original app metadata not found for delete`);
          }

          await window.colanode.executeMutation({
            type: 'metadata.delete',
            namespace: original.namespace,
            key: original.key,
          });
        })
      );
    },
  });
};
