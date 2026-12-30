import { useRouter } from '@tanstack/react-router';
import { useCallback } from 'react';
import { toast } from 'sonner';

import type { LocalPageNode, LocalRecordNode } from '@colanode/client/types';
import { generateId, IdType } from '@colanode/core';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { describeCopies, requestCopy } from '@colanode/ui/lib/duplicate-node';
import { overThisPage } from '@colanode/ui/lib/node-modal';

const NODE_ROUTE = '/workspace/$userId/$nodeId';
const MODAL_ROUTE = '/workspace/$userId/$nodeId/modal/$modalNodeId';

// Every menu that can copy a node looks here, so asking twice, from one menu
// or from two, makes one copy.
const running = new Set<string>();

export const useDuplicateNode = () => {
  const router = useRouter();
  const { userId } = useWorkspace();

  return useCallback(
    async (
      node: LocalPageNode | LocalRecordNode,
      {
        onCreated,
        stay = false,
      }: {
        onCreated?: (nodeId: string) => void;
        /** Leave the copy to be opened from the notice. */
        stay?: boolean;
      } = {}
    ) => {
      const key = `${userId}:${node.id}`;
      if (running.has(key)) return;
      running.add(key);

      const startedAt = router.state.location.pathname;
      const params = router.state.matches.at(-1)?.params as
        | { nodeId?: string }
        | undefined;
      const host = params?.nodeId;
      const open = (nodeId: string) => {
        // A record opens over the page it was copied on, unless that page was
        // the record itself.
        if (node.type === 'record' && host && host !== node.id) {
          return router.navigate({
            to: MODAL_ROUTE,
            params: { userId, nodeId: host, modalNodeId: nodeId },
            // The notice can also be used from another page.
            state:
              (router.state.matches.at(-1)?.params as typeof params)?.nodeId ===
              host
                ? overThisPage
                : undefined,
          });
        }
        return router.navigate({ to: NODE_ROUTE, params: { userId, nodeId } });
      };

      const toastId = toast.loading('Duplicating…');
      try {
        const report = await requestCopy({
          userId,
          nodeId: node.id,
          duplicateId: generateId(
            node.type === 'page' ? IdType.Page : IdType.Record
          ),
        });
        onCreated?.(report.nodeId);
        const notes = describeCopies([report]);
        // Someone who went on to another page meanwhile is not pulled away.
        const opens = !stay && router.state.location.pathname === startedAt;
        const show =
          report.missingFiles.length > 0 ? toast.warning : toast.success;
        show('Duplicated', {
          id: toastId,
          description: notes.length > 0 ? notes.join(' ') : undefined,
          duration: notes.length > 0 || !opens ? 15_000 : undefined,
          action: opens
            ? undefined
            : { label: 'Open', onClick: () => void open(report.nodeId) },
        });
        if (opens) await open(report.nodeId);
      } catch (error) {
        toast.error('Could not duplicate', {
          id: toastId,
          description: error instanceof Error ? error.message : undefined,
          duration: 15_000,
        });
      } finally {
        running.delete(key);
      }
    },
    [router, userId]
  );
};
