import { useRouter } from '@tanstack/react-router';
import { useCallback } from 'react';
import { toast } from 'sonner';

import type { NodeDuplicateReport } from '@colanode/client/mutations';
import type { LocalPageNode, LocalRecordNode } from '@colanode/client/types';
import { generateId, IdType } from '@colanode/core';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

const NODE_ROUTE = '/workspace/$userId/$nodeId';
const MODAL_ROUTE = '/workspace/$userId/$nodeId/modal/$modalNodeId';
const NAMES_SHOWN = 3;

// Every menu that can copy a node looks here, so asking twice, from one menu
// or from two, makes one copy.
const running = new Set<string>();

const describe = (report: NodeDuplicateReport): string[] => {
  const notes: string[] = [];
  const { missingFiles, skippedChildren, sharesDatabases, databasesInSource } =
    report;
  if (missingFiles.length > 0) {
    const names = missingFiles.slice(0, NAMES_SHOWN).join(', ');
    const more = missingFiles.length - NAMES_SHOWN;
    notes.push(
      `Attachments not copied: ${names}${more > 0 ? ` and ${more} more` : ''}.`
    );
  }
  if (skippedChildren > 0) {
    notes.push(
      skippedChildren === 1
        ? '1 subpage was not copied.'
        : `${skippedChildren} subpages were not copied.`
    );
  }
  if (sharesDatabases) {
    notes.push('Databases in the copy show the same rows as the original.');
  }
  if (databasesInSource) {
    notes.push('Deleting the original also deletes the databases in it.');
  }
  return notes;
};

const requestCopy = async (
  userId: string,
  node: LocalPageNode | LocalRecordNode
): Promise<NodeDuplicateReport> => {
  const duplicateId = generateId(
    node.type === 'page' ? IdType.Page : IdType.Record
  );
  for (;;) {
    const result = await window.colanode.executeMutation({
      type: 'node.duplicate',
      userId,
      nodeId: node.id,
      duplicateId,
    });
    if (!result.success) throw new Error(result.error.message);
    if (result.output.status === 'done') return result.output;
  }
};

export const useDuplicateNode = () => {
  const router = useRouter();
  const { userId } = useWorkspace();

  return useCallback(
    async (
      node: LocalPageNode | LocalRecordNode,
      onCreated?: (nodeId: string) => void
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
          });
        }
        return router.navigate({ to: NODE_ROUTE, params: { userId, nodeId } });
      };

      const toastId = toast.loading('Duplicating…');
      try {
        const report = await requestCopy(userId, node);
        onCreated?.(report.nodeId);
        const notes = describe(report);
        // Someone who went on to another page meanwhile is not pulled away.
        const stayed = router.state.location.pathname === startedAt;
        const show =
          report.missingFiles.length > 0 ? toast.warning : toast.success;
        show('Duplicated', {
          id: toastId,
          description: notes.length > 0 ? notes.join(' ') : undefined,
          duration: notes.length > 0 || !stayed ? 15_000 : undefined,
          action: stayed
            ? undefined
            : { label: 'Open', onClick: () => void open(report.nodeId) },
        });
        if (stayed) await open(report.nodeId);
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
