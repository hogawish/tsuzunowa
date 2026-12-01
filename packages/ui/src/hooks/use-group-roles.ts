import { useEffect } from 'react';

import { useQuery } from '@colanode/ui/hooks/use-query';

export const useGroupRoles = (userId: string) => {
  const query = useQuery(
    { type: 'group.access', userId },
    { enabled: !!userId }
  );
  useEffect(() => {
    const subscription = window.eventBus.subscribe((event) => {
      if (
        (event.type === 'collaboration.created' ||
          event.type === 'collaboration.deleted') &&
        event.workspace.userId === userId
      )
        void query.refetch();
    });
    return () => window.eventBus.unsubscribe(subscription);
  }, [userId, query.refetch]);
  return query.data ?? {};
};
