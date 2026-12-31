import { sql, type Kysely } from 'kysely';

import { AccountStatus, UserStatus, WorkspaceStatus } from '@colanode/core';
import type { DatabaseSchema } from '@colanode/server/data/schema';

type Db = Kysely<DatabaseSchema>;

/**
 * The admins of a Space who can manage it now, for a query that calls the
 * Space's node `space`. A group gives viewing or editing only, so everyone who
 * manages a Space is listed on it directly. People who were removed, whose
 * account is suspended or who have not signed up yet cannot manage anything.
 */
const activeAdmins = sql`
  select member.id as user_id
  from jsonb_each_text(coalesce(space.attributes -> 'collaborators', '{}'::jsonb)) as entry
  join users member
    on member.id = entry.key and member.workspace_id = space.workspace_id
  join accounts account on account.id = member.account_id
  where entry.value = 'admin'
    and member.status = ${UserStatus.Active}
    and member.role <> 'none'
    and account.status = ${AccountStatus.Active}
`;

/** Every Space of a workspace with the people who can manage it now. */
export const readActiveSpaceAdmins = async (
  db: Db,
  workspaceId: string
): Promise<{ spaceId: string; adminIds: string[] }[]> => {
  const { rows } = await sql<{ id: string; admin_ids: string[] }>`
    select space.id, array(select user_id from (${activeAdmins}) as admin) as admin_ids
    from nodes space
    where space.workspace_id = ${workspaceId}
      and space.parent_id is null
      and space.type = 'space'
    order by space.created_at, space.id
  `.execute(db);
  return rows.map((row) => ({ spaceId: row.id, adminIds: row.admin_ids }));
};

/**
 * How many Spaces list each person as an admin and have no other active one.
 * People with no such Space are left out.
 */
export const countSpacesWithoutOtherAdmin = async (
  db: Db,
  userIds: string[]
): Promise<Map<string, number>> => {
  if (userIds.length === 0) return new Map();
  const { rows } = await sql<{ id: string; count: string }>`
    select person.id, count(*) as count
    from users person
    join nodes space
      on space.workspace_id = person.workspace_id
      and space.parent_id is null
      and space.type = 'space'
      and space.attributes -> 'collaborators' ->> person.id = 'admin'
    where person.id in (${sql.join(userIds)})
      and not exists (
        select 1 from (${activeAdmins}) as admin where admin.user_id <> person.id
      )
    group by person.id
  `.execute(db);
  return new Map(rows.map((row) => [row.id, Number(row.count)]));
};

/**
 * The same for accounts, over the shared workspaces they can use. Someone who
 * cannot sign in now is not an active admin, so suspending them changes nothing.
 */
export const countSpacesOnlyManagedByAccounts = async (
  db: Db,
  accountIds: string[]
): Promise<Map<string, number>> => {
  if (accountIds.length === 0) return new Map();
  const members = await db
    .selectFrom('users')
    .innerJoin('accounts', 'accounts.id', 'users.account_id')
    .innerJoin('workspaces', 'workspaces.id', 'users.workspace_id')
    .select(['users.id', 'users.account_id'])
    .where('users.account_id', 'in', accountIds)
    .where('users.status', '=', UserStatus.Active)
    .where('users.role', '!=', 'none')
    .where('accounts.status', '=', AccountStatus.Active)
    .where('workspaces.status', 'not in', [
      WorkspaceStatus.Inactive,
      WorkspaceStatus.Moving,
    ])
    // Workspaces made before kinds existed have none and may be shared.
    .where('workspaces.kind', 'is distinct from', 'personal')
    .execute();
  const counts = await countSpacesWithoutOtherAdmin(
    db,
    members.map((member) => member.id)
  );
  const result = new Map<string, number>();
  for (const member of members) {
    const count = counts.get(member.id);
    if (count)
      result.set(
        member.account_id,
        (result.get(member.account_id) ?? 0) + count
      );
  }
  return result;
};
