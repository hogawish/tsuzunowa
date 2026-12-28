import { shareRoleNames } from '@colanode/core';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useLiveQuery } from '@colanode/ui/hooks/use-live-query';

export const YourGroupAccess = ({ nodeIds }: { nodeIds: string[] }) => {
  const { userId } = useWorkspace();
  const query = useLiveQuery(
    { type: 'group.sources', userId },
    { retry: false }
  );
  const grants = query.data?.filter((grant) =>
    nodeIds.includes(grant.targetId)
  );
  return (
    <section className="space-y-2" aria-label="Your group access">
      <h4 className="text-sm font-medium">Your group access</h4>
      <p className="text-xs text-muted-foreground">
        Your group permissions combine with individual and inherited access.
        Group membership does not let you manage access.
      </p>
      {query.isPending ? (
        <p className="text-xs text-muted-foreground">Loading group access…</p>
      ) : query.isError ? (
        <p role="alert" className="text-sm text-destructive">
          Could not load your group access.
        </p>
      ) : grants?.length ? (
        <ul className="space-y-1 text-sm">
          {grants.map((grant) => (
            <li
              key={`${grant.groupId}:${grant.targetId}`}
              className="flex items-center justify-between gap-2"
            >
              <span>{grant.name}</span>
              <span>{shareRoleNames[grant.role]}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-muted-foreground">
          No group grants apply to you here.
        </p>
      )}
    </section>
  );
};
