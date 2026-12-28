import {
  getSpaceRoleName,
  type NodeRole,
  type SpaceAdminRecord,
} from '@colanode/core';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useQuery } from '@colanode/ui/hooks/use-query';

const describe = ({ person, changedBy, after, reason }: SpaceAdminRecord) => {
  if (reason !== null) return `${person} became a Space admin`;
  const by =
    changedBy && changedBy !== person ? `, changed by ${changedBy}` : '';
  return after
    ? `${person} is now ${getSpaceRoleName(after as NodeRole)}${by}`
    : `${person} no longer has direct access${by}`;
};

/**
 * Workspace owners who made themselves administrator of this space. Shown to
 * its administrators, and only when it has happened.
 */
export const SpaceAdminRecords = ({ spaceId }: { spaceId: string }) => {
  const { userId } = useWorkspace();
  const query = useQuery(
    { type: 'space.admin.records', userId, spaceId },
    { retry: false, gcTime: 0 }
  );
  if (query.isError)
    return (
      <p role="alert" className="text-sm text-destructive">
        Could not load which workspace owners became Space admins here.
      </p>
    );
  if (!query.data?.length) return null;
  return (
    <section className="space-y-3" aria-label="Owners who became Space admins">
      <h4 className="text-sm font-medium">Owners who became Space admins</h4>
      <p className="text-xs text-muted-foreground">
        A workspace owner can make themselves a Space admin of this space by
        giving a reason.
      </p>
      <ul className="space-y-3">
        {query.data.map((record) => (
          <li key={record.id} className="text-sm">
            <p>{describe(record)}</p>
            <p className="text-xs text-muted-foreground">
              {new Date(record.occurredAt).toLocaleString()}
            </p>
            {record.reason !== null && (
              <p className="mt-1 whitespace-pre-wrap break-words">
                Reason: {record.reason}
              </p>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
};
