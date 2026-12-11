import { and, eq, useLiveQuery } from '@tanstack/react-db';
import { useCallback } from 'react';

import { collections } from '@colanode/ui/collections';
import { buildMetadataKey } from '@colanode/ui/collections/metadata';

export const useMetadata = <T = string,>(
  namespace: string | undefined,
  key: string | undefined
): [T | undefined, (value: T | undefined) => void] => {
  const metadataQuery = useLiveQuery(
    (q) => {
      if (namespace === undefined || key === undefined) return;

      return q
        .from({ metadata: collections.metadata })
        .where(({ metadata }) =>
          and(eq(metadata.namespace, namespace), eq(metadata.key, key))
        )
        .select(({ metadata }) => ({
          value: metadata.value,
        }))
        .findOne();
    },
    [namespace, key]
  );

  const setValue = useCallback(
    (value: T | undefined) => {
      if (namespace === undefined || key === undefined) return;

      const metadataKey = buildMetadataKey(namespace, key);
      const currentMetadata = collections.metadata.get(metadataKey);

      if (value === undefined) {
        if (currentMetadata) {
          collections.metadata.delete(metadataKey);
        }
      } else {
        const json = JSON.stringify(value);

        if (currentMetadata) {
          collections.metadata.update(metadataKey, (metadata) => {
            metadata.value = json;
            metadata.updatedAt = new Date().toISOString();
          });
        } else {
          const newMetadata = {
            namespace,
            key,
            value: json,
            createdAt: new Date().toISOString(),
            updatedAt: null,
          };

          collections.metadata.insert(newMetadata);
        }
      }
    },
    [namespace, key]
  );

  const parsedValue = metadataQuery.data?.value
    ? (JSON.parse(metadataQuery.data.value) as T)
    : undefined;

  return [parsedValue, setValue];
};
