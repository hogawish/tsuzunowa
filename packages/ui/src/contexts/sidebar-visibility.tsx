import { eq, useLiveQuery } from '@tanstack/react-db';
import { createContext, useContext } from 'react';
import { toast } from 'sonner';

import { LocalNode, LocalSpaceNode } from '@colanode/client/types';
import { archivableTypes, extractNodeRole, hasNodeRole } from '@colanode/core';
import { collections } from '@colanode/ui/collections';
import { useArchives } from '@colanode/ui/contexts/archives';
import { useServer } from '@colanode/ui/contexts/server';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { setNodeArchived } from '@colanode/ui/lib/archive-node';

export const useSpaceSidebarVisibility = (space: LocalSpaceNode) => {
  const workspace = useWorkspace();
  const namespace = `sidebar-hidden:${workspace.userId}:${space.id}`;
  const hiddenItems = useLiveQuery(
    (q) =>
      q
        .from({ metadata: collections.metadata })
        .where(({ metadata }) => eq(metadata.namespace, namespace)),
    [namespace]
  );
  const hiddenIds = new Set(hiddenItems.data?.map((item) => item.key));
  const archives = useArchives();
  const archivesContents = useServer().attributes?.archives === true;
  // Those only the sidebar leaves out. Every browser still holds them.
  const flaggedIds = new Set(
    Object.values(space.children ?? {})
      .filter((child) => child.archived)
      .map((child) => child.id)
  );
  const archivedIds = new Set(
    [...archives]
      .filter(([, archive]) => archive.rootId === space.id)
      .map(([id]) => id)
  );
  const role = extractNodeRole(space, workspace.userId, workspace.groupRoles);
  const canArchive = !!role && hasNodeRole(role, 'admin');

  const setHidden = async (id: string, hidden: boolean) => {
    try {
      const result = await window.colanode.executeMutation(
        hidden
          ? { type: 'metadata.update', namespace, key: id, value: 'true' }
          : { type: 'metadata.delete', namespace, key: id }
      );
      if (!result.success) throw new Error(result.error.message);
      if (!result.output.success)
        throw new Error('Could not save sidebar visibility.');
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : 'Could not save sidebar visibility.'
      );
    }
  };

  const setArchived = async (
    id: string,
    archived: boolean,
    onlyFlag = false
  ) => {
    if (!canArchive) return;
    try {
      if (archivedIds.has(id) && !onlyFlag) {
        await setNodeArchived(workspace.userId, id, archived);
        return;
      }
      const result = await window.colanode.executeMutation({
        type: 'space.child.archive',
        userId: workspace.userId,
        spaceId: space.id,
        childId: id,
        archived,
      });
      if (!result.success) throw new Error(result.error.message);
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : 'Could not save the archive status.'
      );
    }
  };

  return {
    space,
    hiddenIds,
    archives,
    archivedIds,
    flaggedIds,
    /** Archiving takes the contents out of every browser, not only the sidebar. */
    archivesContents: (node: LocalNode) =>
      archivesContents && archivableTypes.some((type) => type === node.type),
    canArchive,
    isVisible: (id: string) =>
      !hiddenIds.has(id) && !archivedIds.has(id) && !flaggedIds.has(id),
    setHidden,
    setArchived,
    showAgain: (id: string) => setArchived(id, false, true),
  };
};

export const SidebarVisibilityContext = createContext<ReturnType<
  typeof useSpaceSidebarVisibility
> | null>(null);

export const useSidebarVisibility = () => useContext(SidebarVisibilityContext);
