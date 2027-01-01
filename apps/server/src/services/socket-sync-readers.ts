import { sql } from 'kysely';

import { UserStatus, openWorkspaceStatuses } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { AskTogether } from '@colanode/server/lib/ask-together';
import { findSyncReaders } from '@colanode/server/lib/groups';

/** Shares in-flight work. A check never uses an answer that started before it. */
export class SocketSyncReaders {
  private readonly readers = new AskTogether<void, Map<string, true | string>>(
    async (key) => {
      const [workspaceId, rootId] = JSON.parse(key) as [string, string | null];
      const users = this.connectedUserIds(workspaceId);
      if (!users.length) return new Map();
      if (rootId !== null)
        return findSyncReaders(workspaceId, rootId, rootId, users);

      const members = await database
        .selectFrom('users')
        .innerJoin('workspaces', 'workspaces.id', 'users.workspace_id')
        .select('users.id')
        .where('users.id', '=', sql<string>`ANY(${users}::varchar[])`)
        .where('users.workspace_id', '=', workspaceId)
        .where('users.status', '=', UserStatus.Active)
        .where('users.role', '!=', 'none')
        .where('workspaces.status', 'in', openWorkspaceStatuses)
        .execute();
      return new Map(members.map(({ id }) => [id, true] as const));
    }
  );

  constructor(
    private readonly connectedUserIds: (workspaceId: string) => string[]
  ) {}

  public async getAccess(
    workspaceId: string,
    userId: string,
    rootId: string | null
  ) {
    const readers = await this.readers.ask(
      JSON.stringify([workspaceId, rootId]),
      undefined
    );
    return readers.get(userId) ?? false;
  }
}
