import { BasicIndex, createCollection } from '@tanstack/react-db';
import { toast } from 'sonner';

import { Metadata } from '@colanode/client/types';
import { initialListSync } from '@colanode/ui/collections/initial-load';
import { APPEARANCE_FONT_KEY } from '@colanode/ui/lib/themes';

export const buildMetadataKey = (namespace: string, key: string) => {
  return `${namespace}.${key}`;
};

export const createMetadataCollection = () => {
  // Keep immediate optimistic updates, but send font saves in account order.
  // A failed write must reject the transaction so the collection rolls back.
  const writes = new Map<string, Promise<void>>();
  const saveFont = async (namespace: string, value: string) => {
    const previous = writes.get(namespace);
    const write = async () => {
      const result = await window.colanode.executeMutation({
        type: 'metadata.update',
        namespace,
        key: APPEARANCE_FONT_KEY,
        value,
      });
      if (!result.success || !result.output.success)
        throw new Error('Could not save font.');
    };
    const next = previous ? previous.then(write, write) : write();
    writes.set(namespace, next);
    try {
      await next;
    } finally {
      if (writes.get(namespace) === next) writes.delete(namespace);
    }
  };
  const reportFailure = () => {
    toast.error('Could not save font.');
  };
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
      if (metadata.key === APPEARANCE_FONT_KEY) {
        void transaction.isPersisted.promise.catch(reportFailure);
        return saveFont(metadata.namespace, metadata.value);
      }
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

          if (original.key === APPEARANCE_FONT_KEY) {
            void transaction.isPersisted.promise.catch(reportFailure);
            return saveFont(original.namespace, changes.value);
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
