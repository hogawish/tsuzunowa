import type { Transaction } from 'kysely';

import {
  AccountStatus,
  extractNodeRole,
  hasWorkspaceRole,
  UserStatus,
  WorkspaceStatus,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { canReadChatNode } from '@colanode/server/lib/chat-policy';
import {
  addRegisteredGuest,
  announceAddedGuest,
  createGuestInvitation,
  findInviteeMembership,
  hashInvitationToken,
  joinWorkspaceAsGuest,
  publishGuestJoined,
} from '@colanode/server/lib/guest-invitations';
import { fetchNodeTree, mapNode } from '@colanode/server/lib/nodes';
import { canReachEverything } from '@colanode/server/lib/page-share-reach';
import type { PageShareRole } from '@colanode/server/lib/page-shares';

export const setPageGrant = (
  trx: Transaction<DatabaseSchema>,
  pageId: string,
  memberId: string,
  role: PageShareRole,
  includeEverything = false
) =>
  trx
    .insertInto('page_shares')
    .values({
      page_id: pageId,
      viewer_id: memberId,
      role,
      include_everything: includeEverything,
    })
    .onConflict((conflict) =>
      conflict.columns(['page_id', 'viewer_id']).doUpdateSet({ role })
    )
    .execute();

export const inviteToPage = async (input: {
  pageId: string;
  workspaceId: string;
  inviterId: string;
  canInviteNewMember: boolean;
  email: string;
  role: PageShareRole;
  /** Adds someone registered at once, or refuses. Never makes a link. */
  direct?: boolean;
  /** Reaches everything below the page, if they can see its space already. */
  includeEverything?: boolean;
}) => {
  const result = await database.transaction().execute(async (trx) => {
    const email = input.email.trim().toLowerCase();
    const member = await findInviteeMembership(trx, input.workspaceId, email);
    if (
      member &&
      (member.status !== UserStatus.Active ||
        member.role === 'none' ||
        member.account_status === AccountStatus.Suspended)
    )
      return null;
    if (member?.account_status === AccountStatus.Active) {
      await trx
        .deleteFrom('page_invitations')
        .where('page_id', '=', input.pageId)
        .where('email', '=', email)
        .execute();
      await setPageGrant(
        trx,
        input.pageId,
        member.id,
        input.role,
        input.includeEverything === true &&
          (await canReachEverything(
            input.workspaceId,
            input.pageId,
            { kind: 'viewer', viewerId: member.id },
            trx
          ))
      );
      return { type: 'shared' as const, added: undefined };
    }
    if (input.direct) {
      if (member) return null;
      const added = await addRegisteredGuest(trx, { ...input, email });
      if (!added) return null;
      await trx
        .deleteFrom('page_invitations')
        .where('page_id', '=', input.pageId)
        .where('email', '=', email)
        .execute();
      await setPageGrant(trx, input.pageId, added.userId, input.role);
      return { type: 'shared' as const, added };
    }
    if (!input.canInviteNewMember) return null;

    const { token, invitation } = createGuestInvitation(
      input.inviterId,
      input.role
    );
    await trx
      .insertInto('page_invitations')
      .values({ page_id: input.pageId, email, ...invitation })
      .onConflict((conflict) =>
        conflict.columns(['page_id', 'email']).doUpdateSet(invitation)
      )
      .execute();
    return { type: 'invited' as const, token };
  });
  if (result?.type === 'shared') {
    if (result.added) await announceAddedGuest(input.workspaceId, result.added);
    return { type: result.type };
  }
  return result;
};

export const acceptPageInvitation = async (
  accountId: string,
  token: string
) => {
  const result = await database.transaction().execute(async (trx) => {
    const account = await trx
      .selectFrom('accounts')
      .select(['id', 'email', 'name', 'avatar'])
      .where('id', '=', accountId)
      .where('status', '=', AccountStatus.Active)
      .executeTakeFirst();
    if (!account) return null;
    const invitation = await trx
      .selectFrom('page_invitations')
      .selectAll()
      .where('token_hash', '=', hashInvitationToken(token))
      .where('email', '=', account.email.toLowerCase())
      .where('expires_at', '>', new Date())
      .forUpdate()
      .executeTakeFirst();
    if (!invitation) return null;

    const tree = await fetchNodeTree(invitation.page_id);
    const page = tree.at(-1);
    if (page?.type !== 'page' || page.id !== invitation.page_id) return null;
    const workspaceId = page.workspace_id;
    if (!(await canReadChatNode(workspaceId, page.id))) return null;
    const workspace = await trx
      .selectFrom('workspaces')
      .select(['status', 'kind'])
      .where('id', '=', workspaceId)
      .executeTakeFirst();
    const inviter = await trx
      .selectFrom('users')
      .innerJoin('accounts', 'accounts.id', 'users.account_id')
      .select(['users.id', 'users.status', 'users.role', 'users.account_id'])
      .where('users.id', '=', invitation.inviter_id)
      .where('users.workspace_id', '=', workspaceId)
      .where('accounts.status', '=', AccountStatus.Active)
      .executeTakeFirst();
    if (
      workspace?.status !== WorkspaceStatus.Active ||
      inviter?.status !== UserStatus.Active ||
      !hasWorkspaceRole(inviter.role, 'admin') ||
      extractNodeRole(tree.map(mapNode), inviter.id) !== 'admin'
    )
      return null;

    const member = await joinWorkspaceAsGuest(
      trx,
      { id: workspaceId, kind: workspace.kind },
      account,
      inviter.account_id
    );
    if (!member) return null;
    await setPageGrant(trx, page.id, member.userId, invitation.role);
    await trx
      .deleteFrom('page_invitations')
      .where('token_hash', '=', invitation.token_hash)
      .execute();

    return { workspaceId, pageId: page.id, ...member };
  });
  if (result) publishGuestJoined(accountId, result);
  return result;
};
