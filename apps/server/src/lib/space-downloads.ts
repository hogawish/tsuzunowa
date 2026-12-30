import {
  extractNodeRole,
  type NodeRole,
  type SpaceDownloads,
  type SpaceDownloadsSettings,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { createAccessReader } from '@colanode/server/lib/access-monitor/access';
import {
  allowsDownload,
  readSpaceDownloads,
} from '@colanode/server/lib/file-downloads';
import {
  getUserSpaceGroupRoles,
  strongestRole,
} from '@colanode/server/lib/groups';
import { mapNode } from '@colanode/server/lib/nodes';

type Place = { workspaceId: string; spaceId: string };

/** Null unless this person is an administrator of the space. */
export const readSpaceDownloadsSettings = async (
  { workspaceId, spaceId }: Place,
  userId: string
): Promise<SpaceDownloadsSettings | null> => {
  const row = await database
    .selectFrom('nodes')
    .selectAll()
    .where('id', '=', spaceId)
    .where('workspace_id', '=', workspaceId)
    .where('type', '=', 'space')
    .executeTakeFirst();
  if (!row) return null;
  const space = mapNode(row);
  const own = await getUserSpaceGroupRoles(workspaceId, userId);
  if (extractNodeRole(space, userId, own) !== 'admin') return null;

  const [people, shares, grants, downloads] = await Promise.all([
    createAccessReader(workspaceId, userId).people(),
    database
      .selectFrom('page_shares as share')
      .innerJoin('nodes as page', 'page.id', 'share.page_id')
      .select(['share.viewer_id as user_id', 'share.role'])
      .where('page.root_id', '=', spaceId)
      .execute(),
    database
      .selectFrom('workspace_group_grants as grant')
      .innerJoin('workspace_group_members as member', (join) =>
        join
          .onRef('member.group_id', '=', 'grant.group_id')
          .onRef('member.workspace_id', '=', 'grant.workspace_id')
      )
      .innerJoin('nodes as target', 'target.id', 'grant.target_id')
      .select(['member.user_id', 'grant.role', 'target.type'])
      .where('grant.workspace_id', '=', workspaceId)
      .where('target.root_id', '=', spaceId)
      .execute(),
    readSpaceDownloads(spaceId),
  ]);

  const spaceRoles = new Map<string, NodeRole | null>();
  const pageRoles = new Map<string, NodeRole | null>();
  const add = (
    roles: Map<string, NodeRole | null>,
    { user_id, role }: { user_id: string; role: NodeRole }
  ) => roles.set(user_id, strongestRole(roles.get(user_id), role));
  for (const share of shares) add(pageRoles, share);
  for (const grant of grants)
    add(grant.type === 'space' ? spaceRoles : pageRoles, grant);

  const count = (level: SpaceDownloads) => {
    const result = { total: 0, throughPages: 0 };
    for (const { userId, canEnter } of people) {
      if (!canEnter) continue;
      const role = strongestRole(
        extractNodeRole(space, userId),
        spaceRoles.get(userId)
      );
      const pageRole = pageRoles.get(userId);
      if (role && allowsDownload(level, role)) result.total++;
      else if (pageRole && allowsDownload(level, pageRole)) {
        result.total++;
        result.throughPages++;
      }
    }
    return result;
  };
  return {
    downloads,
    people: {
      everyone: count('everyone'),
      editors: count('editors'),
      admins: count('admins'),
    },
  };
};

/**
 * Applies from the next file that somebody asks for. The database records the
 * change in the access history.
 */
export const setSpaceDownloads = (
  { workspaceId, spaceId }: Place,
  userId: string,
  downloads: SpaceDownloads
): Promise<boolean> =>
  database.transaction().execute(async (trx) => {
    // Their role may have changed since the request was let in. Hold it.
    const row = await trx
      .selectFrom('nodes')
      .selectAll()
      .where('id', '=', spaceId)
      .where('workspace_id', '=', workspaceId)
      .where('type', '=', 'space')
      .forUpdate()
      .executeTakeFirst();
    if (!row) return false;
    const groupRoles = await getUserSpaceGroupRoles(
      workspaceId,
      userId,
      trx,
      true
    );
    if (extractNodeRole(mapNode(row), userId, groupRoles) !== 'admin')
      return false;

    if (downloads === 'everyone') {
      await trx
        .deleteFrom('space_download_limits')
        .where('space_id', '=', spaceId)
        .execute();
      return true;
    }
    const values = {
      downloads,
      updated_by: userId,
      updated_at: new Date(),
    };
    await trx
      .insertInto('space_download_limits')
      .values({ space_id: spaceId, workspace_id: workspaceId, ...values })
      .onConflict((conflict) =>
        conflict
          .column('space_id')
          .doUpdateSet(values)
          .where('space_download_limits.downloads', '!=', downloads)
      )
      .execute();
    return true;
  });
