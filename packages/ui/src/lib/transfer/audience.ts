import type { LocalNode } from '@colanode/client/types';
import {
  extractNodeCollaborators,
  extractNodeRole,
  type NodeRole,
} from '@colanode/core';

export type Audience = {
  people: string[];
  groups: string[];
  /** Set when somebody who is not named here may read it too. */
  isPartial: boolean;
};

const run = async <T>(ask: () => Promise<T>): Promise<T | null> => {
  try {
    return await ask();
  } catch {
    return null;
  }
};

/**
 * Who can read what is put into the last of these nodes, apart from the person
 * who asks. Only somebody who manages a space can see all of it.
 */
export const readAudience = async (
  userId: string,
  path: LocalNode[],
  groupRoles?: Record<string, NodeRole>
): Promise<Audience> => {
  const users = new Map(
    (await window.colanode.executeQuery({ type: 'user.list', userId })).map(
      (user) => [user.id, user.customName || user.name]
    )
  );
  const people = new Map<string, string>();
  const groups = new Map<string, string>();
  let isPartial = extractNodeRole(path, userId, groupRoles) !== 'admin';
  for (const id of Object.keys(extractNodeCollaborators(path)))
    people.set(id, users.get(id) ?? 'Unknown person');
  if (!isPartial)
    for (const node of path) {
      const target = await run(() =>
        window.colanode.executeQuery({
          type: 'group.target',
          userId,
          targetId: node.id,
        })
      );
      if (target)
        for (const grant of target.grants)
          groups.set(grant.groupId, grant.name);
      else isPartial = true;
      if (node.type !== 'page') continue;
      const shares = await run(() =>
        window.colanode.executeMutation({
          type: 'page.share',
          action: 'list',
          userId,
          pageId: node.id,
        })
      );
      if (shares?.success && shares.output.action === 'list') {
        for (const viewer of shares.output.viewers)
          people.set(viewer.id, viewer.name);
        for (const { email } of shares.output.invitations ?? [])
          people.set(email, `${email} (invited)`);
      } else isPartial = true;
    }
  people.delete(userId);
  const sorted = (names: Map<string, string>) =>
    [...names.values()].sort((a, b) => a.localeCompare(b));
  return { people: sorted(people), groups: sorted(groups), isPartial };
};
