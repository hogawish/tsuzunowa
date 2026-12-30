import { eq, inArray, useLiveQuery } from '@tanstack/react-db';
import { useMemo, useState } from 'react';

import type { LocalFolderNode } from '@colanode/client/types';
import { Avatar } from '@colanode/ui/components/avatars/avatar';
import { useSidebarSpace } from '@colanode/ui/components/layouts/sidebars/use-sidebar-space';
import { Button } from '@colanode/ui/components/ui/button';
import { Link } from '@colanode/ui/components/ui/link';
import { useArchives } from '@colanode/ui/contexts/archives';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { folderItemTypes, sortSpaceChildren } from '@colanode/ui/lib/spaces';

const ITEMS_PER_PAGE = 100;

/** The pages, databases and folders right in a folder, in the sidebar's order. */
export const FolderItems = ({ folder }: { folder: LocalFolderNode }) => {
  const { userId, collections } = useWorkspace();
  const archives = useArchives();
  const space = useSidebarSpace(folder.rootId);
  const [shown, setShown] = useState(ITEMS_PER_PAGE);
  const query = useLiveQuery(
    (q) =>
      q
        .from({ nodes: collections.nodes })
        .where(({ nodes }) => eq(nodes.parentId, folder.id))
        .where(({ nodes }) => inArray(nodes.type, [...folderItemTypes]))
        .orderBy(({ nodes }) => nodes.id, 'asc'),
    [userId, folder.id]
  );
  const items = useMemo(() => {
    const present = query.data.filter((item) => !archives.has(item.id));
    return space ? sortSpaceChildren(space, present) : present;
  }, [space, query.data, archives]);
  if (items.length === 0) return null;

  return (
    <section aria-label="Pages, databases and folders">
      <ul className="grid gap-x-4 sm:grid-cols-2 lg:grid-cols-3">
        {items.slice(0, shown).map((item) => {
          const name = ('name' in item && item.name) || 'Unnamed';
          return (
            <li key={item.id} className="min-w-0">
              <Link
                from="/workspace/$userId"
                to="$nodeId"
                params={{ nodeId: item.id }}
                className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-accent"
              >
                <Avatar
                  id={item.id}
                  avatar={'avatar' in item ? item.avatar : null}
                  name={name}
                  className="size-4 shrink-0"
                />
                <span className="truncate" title={name}>
                  {name}
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
      {items.length > shown && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => setShown(shown + ITEMS_PER_PAGE)}
        >
          Show more ({items.length - shown})
        </Button>
      )}
    </section>
  );
};
