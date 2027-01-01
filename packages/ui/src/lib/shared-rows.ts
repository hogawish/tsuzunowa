// Added in the Tsuzunowa fork.
import {
  BasicIndex,
  createCollection,
  localOnlyCollectionOptions,
} from '@tanstack/react-db';
import { isEqual } from 'lodash-es';

import type { SharedRecordPatch } from '@colanode/client/mutations';
import type { LocalNode } from '@colanode/client/types';
import type { FieldValue } from '@colanode/core';

export const sharedRecordDraftFields = (
  fields: Record<string, FieldValue>,
  draft: SharedRecordPatch['fields']
) => {
  const next = { ...fields };
  for (const [key, value] of Object.entries(draft)) {
    if (value) next[key] = value;
    else delete next[key];
  }
  return next;
};

/**
 * The rows of a shared database on this screen. What the server has goes in
 * under what somebody is typing, which stays until it is saved.
 */
export const createSharedRows = (initial: LocalNode[]) => {
  const stored = new Map(initial.map((node) => [node.id, node]));
  const options = localOnlyCollectionOptions<LocalNode, string>({
    getKey: (node) => node.id,
    defaultIndexType: BasicIndex,
    autoIndex: 'eager',
    initialData: initial,
  });
  let sync: Parameters<typeof options.sync.sync>[0] | undefined;
  const nodes = createCollection({
    ...options,
    sync: {
      ...options.sync,
      sync: (params: NonNullable<typeof sync>) => {
        sync = params;
        return options.sync.sync(params);
      },
    },
  });

  const write = (type: 'insert' | 'update' | 'delete', node: LocalNode) => {
    if (type === 'delete') stored.delete(node.id);
    else stored.set(node.id, node);
    sync?.begin();
    sync?.write({ type, value: node });
    sync?.commit();
  };

  return {
    nodes,
    /** What the server has, without what is being typed. */
    stored: (id: string) => stored.get(id),
    /** An answer from before a save of this screen is older than the row. */
    receive: (next: LocalNode[]) => {
      const ids = new Set(next.map(({ id }) => id));
      for (const node of [...stored.values()])
        if (!ids.has(node.id)) write('delete', node);
      for (const node of next) {
        const held = stored.get(node.id);
        if (!held) write('insert', node);
        else if (
          BigInt(held.serverRevision) <= BigInt(node.serverRevision) &&
          !isEqual(held, node)
        )
          write('update', node);
      }
    },
    saved: (
      id: string,
      patch: Pick<SharedRecordPatch, 'name' | 'fields'>,
      revision: string
    ) => {
      const held = stored.get(id);
      if (held?.type !== 'record') return;
      const fields = sharedRecordDraftFields(held.fields, patch.fields);
      write('update', {
        ...held,
        ...(patch.name !== undefined && { name: patch.name }),
        fields,
        serverRevision: revision,
      });
    },
  };
};

export type SharedRows = ReturnType<typeof createSharedRows>;
