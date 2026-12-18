// Giving a group access to a space, rather than naming each person on it.
//
// Being in a workspace lets somebody sign in; it shows them nothing. What they
// can see is decided per space. Granting that to a group keeps the decision in
// one place: people join and leave the group, and every space the group can
// reach follows, so access never has to be unpicked space by space.
import assert from 'node:assert/strict';

export const GROUP_ROLES = ['viewer', 'editor'] as const;
export type GroupRole = (typeof GROUP_ROLES)[number];

export type Workspace = {
  url: (path: string) => URL;
  token: string;
  workspaceId: string;
};

export type WorkspaceGroup = {
  id: string;
  name: string;
  description: string;
  members: { userId: string; name: string }[];
};

async function call<T>(
  workspace: Workspace,
  path: string,
  body?: unknown
): Promise<T> {
  const response = await fetch(
    workspace.url('/client/v1/workspaces/' + workspace.workspaceId + path),
    {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        authorization: 'Bearer ' + workspace.token,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
    }
  );
  const result = (await response.json().catch(() => ({}))) as T & {
    message?: string;
  };
  assert(
    response.ok,
    result.message ?? 'The server refused this: HTTP ' + response.status
  );
  return result;
}

export async function listGroups(
  workspace: Workspace
): Promise<WorkspaceGroup[]> {
  const result = await call<{ groups: WorkspaceGroup[] }>(workspace, '/groups/');
  return result.groups ?? [];
}

/** The group of this name, made if it is not there yet. */
export async function findOrCreateGroup(
  workspace: Workspace,
  name: string,
  description: string
): Promise<{ group: WorkspaceGroup | undefined; groupId: string; made: boolean }> {
  const existing = (await listGroups(workspace)).find(
    (group) => group.name === name
  );
  if (existing) return { group: existing, groupId: existing.id, made: false };
  const created = await call<{ groupId: string }>(workspace, '/groups/manage', {
    action: 'create',
    name,
    description,
  });
  return { group: undefined, groupId: created.groupId, made: true };
}

/** Adds the people who are not members yet, one request each. */
export async function addMembers(
  workspace: Workspace,
  groupId: string,
  userIds: string[],
  onProgress?: (done: number, total: number) => void
): Promise<{ added: number; failed: { userId: string; error: string }[] }> {
  const failed: { userId: string; error: string }[] = [];
  let added = 0;
  for (const [index, userId] of userIds.entries()) {
    try {
      await call(workspace, '/groups/manage', {
        action: 'member.add',
        groupId,
        targetUserId: userId,
      });
      added++;
    } catch (error) {
      failed.push({
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    onProgress?.(index + 1, userIds.length);
  }
  return { added, failed };
}

/** Lets the group reach this space or page. Setting it again is harmless. */
export async function grant(
  workspace: Workspace,
  groupId: string,
  targetId: string,
  role: GroupRole
): Promise<void> {
  await call(workspace, '/groups/manage', {
    action: 'grant.set',
    groupId,
    targetId,
    role,
  });
}
