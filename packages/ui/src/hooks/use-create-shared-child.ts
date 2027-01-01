import { useRef, useState } from 'react';
import { toast } from 'sonner';

import { generateId, IdType } from '@colanode/core';

export const useCreateSharedChild = (userId: string) => {
  const requests = useRef(new Map<string, string>());
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const create = async (
    rootId: string,
    parentId: string,
    kind: 'page' | 'record'
  ) => {
    if (running.current) return null;
    running.current = true;
    setBusy(true);
    const key = JSON.stringify([rootId, parentId, kind]);
    const childId =
      requests.current.get(key) ??
      generateId(kind === 'page' ? IdType.Page : IdType.Record);
    requests.current.set(key, childId);
    try {
      const result = await window.colanode.executeMutation({
        type: 'page.share',
        action: 'create-shared-child',
        userId,
        pageId: parentId,
        rootId,
        childId,
        kind,
        name: kind === 'page' ? 'Untitled' : '',
      });
      if (!result.success) throw new Error(result.error.message);
      if (result.output.action !== 'create-shared-child')
        throw new Error('Could not add this item.');
      // Without an answer it may be there, and is asked for under the same ID.
      requests.current.delete(key);
      if (!result.output.id) throw new Error(result.output.refused);
      return result.output.id;
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : 'Could not add this item.'
      );
      return null;
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  return { busy, create };
};
