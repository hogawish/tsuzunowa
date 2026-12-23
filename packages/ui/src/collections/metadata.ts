import { BasicIndex, createCollection } from '@tanstack/react-db';
import { toast } from 'sonner';

import type {
  MetadataDeleteMutationInput,
  MetadataUpdateMutationInput,
} from '@colanode/client/mutations';
import { Metadata } from '@colanode/client/types';
import { initialListSync } from '@colanode/ui/collections/initial-load';
import {
  APPEARANCE_FONT_KEY,
  APPEARANCE_THEME_KEY,
} from '@colanode/ui/lib/themes';

export const buildMetadataKey = (namespace: string, key: string) => {
  return `${namespace}.${key}`;
};

// Account settings that apply before they are stored. If the write fails the
// collection puts the old value back, so the reader has to be told why.
const failureMessages: Record<string, string> = {
  [APPEARANCE_FONT_KEY]: 'Could not save font.',
  [APPEARANCE_THEME_KEY]: 'Could not save theme.',
};

export const createMetadataCollection = () => {
  // Dispatch immediately. The worker orders appearance writes with account logout.
  const save = async (
    input: MetadataUpdateMutationInput | MetadataDeleteMutationInput,
    isPersisted: Promise<unknown>
  ) => {
    const message = failureMessages[input.key]!;
    void isPersisted.catch(() => {
      toast.error(message);
    });
    const result = await window.colanode.executeMutation(input);
    if (!result.success || !result.output.success) throw new Error(message);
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
      const input = {
        type: 'metadata.update' as const,
        namespace: metadata.namespace,
        key: metadata.key,
        value: metadata.value,
      };
      if (Object.hasOwn(failureMessages, metadata.key)) {
        return save(input, transaction.isPersisted.promise);
      }
      return await window.colanode.executeMutation(input);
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

          const input = {
            type: 'metadata.update' as const,
            namespace: original.namespace,
            key: original.key,
            value: changes.value,
          };
          if (Object.hasOwn(failureMessages, original.key)) {
            return save(input, transaction.isPersisted.promise);
          }
          return await window.colanode.executeMutation(input);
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

          const input = {
            type: 'metadata.delete' as const,
            namespace: original.namespace,
            key: original.key,
          };
          if (Object.hasOwn(failureMessages, original.key)) {
            return save(input, transaction.isPersisted.promise);
          }
          await window.colanode.executeMutation(input);
        })
      );
    },
  });
};
