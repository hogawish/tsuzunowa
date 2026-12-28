import { useQuery } from '@colanode/ui/hooks/use-query';

/** Says before a change how many spaces it leaves without an active admin. */
export const SpaceAdminWarning = ({
  count,
  until,
}: {
  count: number;
  /** When someone can manage the spaces again. */
  until: string;
}) =>
  count > 0 ? (
    <p role="alert" className="text-destructive">
      No one else is an active Space admin of{' '}
      {count === 1 ? '1 space' : `${count} spaces`} they manage.{' '}
      {count === 1 ? 'It has' : 'They have'} no active Space admin until {until}
      . To avoid this, have them add another Space admin there first.
    </p>
  ) : null;

/** The same for removing someone from one workspace. */
export const MemberSpaceAdminWarning = ({
  userId,
  targetUserId,
}: {
  userId: string;
  targetUserId: string;
}) => {
  const access = useQuery(
    { type: 'user.previous-access', userId, targetUserId },
    { retry: false, gcTime: 0, staleTime: 0 }
  );
  if (access.isError)
    return (
      <p role="alert" className="text-destructive">
        Could not check which spaces they are the only Space admin of.
      </p>
    );
  if (!access.data)
    return <p role="status">Checking the spaces they manage…</p>;
  return (
    <SpaceAdminWarning
      count={access.data.spacesWithoutOtherAdmin}
      until="you let them back in with their earlier access"
    />
  );
};
