import { useLiveQuery, eq } from '@tanstack/react-db';
import { useQuery } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';

import { extractNodeRole, hasNodeRole } from '@colanode/core';
import { Link } from '@colanode/ui/components/ui/link';
import { useServer } from '@colanode/ui/contexts/server';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { listTrash } from '@colanode/ui/lib/trash';

/** For whoever can edit something, always in the same place. */
export const SidebarTrash = () => {
  const { userId, role, groupRoles, collections } = useWorkspace();
  const isKept = !!useServer().attributes?.trashDays;
  const spaces = useLiveQuery(
    (q) =>
      q
        .from({ nodes: collections.nodes })
        .where(({ nodes }) => eq(nodes.type, 'space')),
    [collections.nodes]
  );
  const isEditor =
    role === 'owner' ||
    role === 'admin' ||
    !!spaces.data?.some((space) => {
      const own = extractNodeRole(space, userId, groupRoles);
      return !!own && hasNodeRole(own, 'editor');
    });
  // Pages can be shared to edit without a Space, and the last Space that
  // somebody could edit can itself be in the trash. The server knows.
  const { data: hasItems } = useQuery({
    queryKey: ['trash', userId, 'any', spaces.data?.length],
    queryFn: async () => (await listTrash({ userId })).items.length > 0,
    enabled: isKept && !isEditor && !spaces.isLoading,
    retry: false,
  });
  if (!isKept || !(isEditor || hasItems)) return null;
  return (
    <Link
      to="/workspace/$userId/trash"
      params={{ userId }}
      aria-label="Trash"
      title="Trash"
      className="sidebar-menu-icon flex size-10 items-center justify-center rounded-md hover:bg-sidebar-accent"
      activeProps={{ className: 'bg-sidebar-accent' }}
    >
      <Trash2 className="size-5 text-muted-foreground" />
    </Link>
  );
};
