import type { Kysely, Transaction } from 'kysely';

import {
  extractNodeCollaborators,
  type Node,
  type PageShareSubject,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { includesSuspendedMember } from '@colanode/server/lib/suspended-members';

/** Everybody in the workspace who can see the space that this page is in. */
export const readSpaceReaders = async (
  workspaceId: string,
  pageId: string,
  db: Kysely<DatabaseSchema> = database
): Promise<Set<string>> => {
  const space = await db
    .selectFrom('nodes as page')
    .innerJoin('nodes as space', 'space.id', 'page.root_id')
    .select(['space.id', 'space.attributes'])
    .where('page.id', '=', pageId)
    .where('page.workspace_id', '=', workspaceId)
    .where('page.type', '=', 'page')
    .where('space.workspace_id', '=', workspaceId)
    .where('space.type', '=', 'space')
    .executeTakeFirst();
  if (!space) return new Set();
  const grouped = await db
    .selectFrom('workspace_group_grants as grant')
    .innerJoin('workspace_group_members as member', (join) =>
      join
        .onRef('member.group_id', '=', 'grant.group_id')
        .onRef('member.workspace_id', '=', 'grant.workspace_id')
    )
    .select('member.user_id')
    .where('grant.workspace_id', '=', workspaceId)
    .where('grant.target_id', '=', space.id)
    .execute();
  return new Set([
    ...Object.keys(
      extractNodeCollaborators({ ...space.attributes, id: space.id } as Node)
    ),
    ...grouped.map(({ user_id }) => user_id),
  ]);
};

const readSubjectPeople = async (
  db: Kysely<DatabaseSchema>,
  workspaceId: string,
  subject: PageShareSubject
) => {
  if (subject.kind === 'viewer') return [subject.viewerId];
  const members = await db
    .selectFrom('workspace_group_members')
    .select('user_id')
    .where('workspace_id', '=', workspaceId)
    .where('group_id', '=', subject.groupId)
    .execute();
  return members.map(({ user_id }) => user_id);
};

/**
 * Whether a share with this person or group may reach everything below the
 * page. Only while all of them can see its space already, so that it never
 * shows anybody something new: it adds what they may do there.
 */
export const canReachEverything = async (
  workspaceId: string,
  pageId: string,
  subject: PageShareSubject,
  db: Kysely<DatabaseSchema> = database
): Promise<boolean> => {
  const people = await readSubjectPeople(db, workspaceId, subject);
  const readers = await readSpaceReaders(workspaceId, pageId, db);
  return people.length > 0 && people.every((id) => readers.has(id));
};

/**
 * Changes how far an existing share reaches. Whoever calls this has checked
 * that the actor manages the page.
 */
export const setPageReach = async (
  trx: Transaction<DatabaseSchema>,
  workspaceId: string,
  pageId: string,
  subject: PageShareSubject,
  enabled: boolean
): Promise<'done' | 'not-shared' | 'cannot-see-space'> => {
  if (enabled) {
    const people = await readSubjectPeople(trx, workspaceId, subject);
    if (
      !(await canReachEverything(workspaceId, pageId, subject, trx)) ||
      (await includesSuspendedMember(trx, people))
    )
      return 'cannot-see-space';
  }
  const updated =
    subject.kind === 'viewer'
      ? await trx
          .updateTable('page_shares')
          .set({ include_everything: enabled })
          .where('page_id', '=', pageId)
          .where('viewer_id', '=', subject.viewerId)
          .returning('page_id')
          .executeTakeFirst()
      : await trx
          .updateTable('workspace_group_grants')
          .set({ include_everything: enabled })
          .where('workspace_id', '=', workspaceId)
          .where('target_id', '=', pageId)
          .where('group_id', '=', subject.groupId)
          .returning('target_id')
          .executeTakeFirst();
  return updated ? 'done' : 'not-shared';
};

export const reachRefusals = {
  'not-shared': 'This page share no longer exists.',
  'cannot-see-space':
    'This works only for people who can already see the Space of this page.',
} as const;
