import { useEffect, useState } from 'react';

import { LocalNode } from '@colanode/client/types';
import { useArchives } from '@colanode/ui/contexts/archives';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

const RETRY_DELAY = 1_000;
const ATTEMPTS = 5;

type Chain = { ids: string[]; isWhole: boolean };

/** Every cell of a column asks about the same database at once. */
const reading = new Map<string, Promise<Chain>>();

const readChain = async (userId: string, nodeId: string): Promise<Chain> => {
  const ids: string[] = [];
  let next: string | null = nodeId;
  while (next && !ids.includes(next)) {
    ids.push(next);
    const nodes: LocalNode[] = await window.colanode.executeQuery({
      type: 'node.list',
      userId,
      filters: [{ field: ['id'], operator: 'eq', value: next }],
      sorts: [],
      limit: 1,
    });
    const node = nodes[0];
    if (!node) return { ids, isWhole: false };
    next = 'parentId' in node ? (node.parentId ?? null) : null;
  }
  return { ids, isWhole: true };
};

const readChainOnce = (userId: string, nodeId: string) => {
  const key = `${userId}.${nodeId}`;
  const current = reading.get(key);
  if (current) return current;
  const chain = readChain(userId, nodeId).finally(() => reading.delete(key));
  reading.set(key, chain);
  return chain;
};

/**
 * Whether a node, or anything above it, is archived. For what is shown outside
 * of its own page, where the context does not say so. Nothing is read while
 * nothing is archived.
 */
export const useIsArchived = (nodeId: string | null | undefined): boolean => {
  const { userId } = useWorkspace();
  const archives = useArchives();
  const [chain, setChain] = useState<Chain & { nodeId: string }>();
  const isAsked = !!nodeId && archives.size > 0;

  useEffect(() => {
    if (!isAsked) return;
    let left = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async (attempt: number) => {
      const result = await readChainOnce(userId, nodeId).catch(() => null);
      if (left) return;
      if (result) setChain({ ...result, nodeId });
      // What is above it may arrive a moment later.
      if (!result?.isWhole && attempt < ATTEMPTS)
        timer = setTimeout(() => void ask(attempt + 1), RETRY_DELAY);
    };
    void ask(1);
    return () => {
      left = true;
      clearTimeout(timer);
    };
  }, [userId, nodeId, isAsked]);

  if (!isAsked) return false;
  if (archives.has(nodeId)) return true;
  return chain?.nodeId === nodeId && chain.ids.some((id) => archives.has(id));
};
