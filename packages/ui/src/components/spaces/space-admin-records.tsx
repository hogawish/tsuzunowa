import type { SpaceAdminRecord } from '@colanode/core';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import { useQuery } from '@colanode/ui/hooks/use-query';

const roleLabels: Record<string, string> = {
  admin: 'administrator',
  editor: 'editor',
  collaborator: 'collaborator',
  viewer: 'viewer',
};
const roleLabel = (role: string) => roleLabels[role] ?? role;

const describe = ({ person, changedBy, after, reason }: SpaceAdminRecord) => {
  if (reason !== null) return `${person} became an administrator`;
  const by =
    changedBy && changedBy !== person ? `, changed by ${changedBy}` : '';
  return after
    ? `${person} is now ${roleLabel(after)}${by}`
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
        Could not load which workspace owners became administrators here.
      </p>
    );
  if (!query.data?.length) return null;
  return (
    <section
      className="space-y-3"
      aria-label="Owners who became administrators"
    >
      <h4 className="text-sm font-medium">Owners who became administrators</h4>
      <p className="text-xs text-muted-foreground">
        A workspace owner can make themselves an administrator of this space by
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
