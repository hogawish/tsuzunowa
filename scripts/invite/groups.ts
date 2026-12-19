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
  const result = await call<{ groups: WorkspaceGroup[] }>(
    workspace,
    '/groups/'
  );
  assert(Array.isArray(result.groups), 'Invalid group directory response.');
  return result.groups;
}

/** Existing groups cannot be safely reused: this API cannot list all grants. */
export async function preflightGroup(
  workspace: Workspace,
  name: string,
  targetId: string
) {
  const groups = await listGroups(workspace);
  assert(
    !groups.some((group) => group.name === name),
    'Group name already exists (possibly ambiguous). No invitations made. Choose a new name; existing group reuse is unsupported.'
  );
  const target = await call<{ groups: { id: string }[]; grants: unknown[] }>(
    workspace,
    '/groups/targets/' + encodeURIComponent(targetId)
  );
  assert(
    Array.isArray(target.groups) && Array.isArray(target.grants),
    'Invalid target preflight response.'
  );
  return {
    workspaceId: workspace.workspaceId,
    targetId,
    name,
    existingGroupIds: groups.map((group) => group.id),
    grants: target.grants,
  };
}

export async function createGroup(
  workspace: Workspace,
  name: string
): Promise<string> {
  const created = await call<{ groupId: string }>(workspace, '/groups/manage', {
    action: 'create',
    name,
    description: 'CSV invitation batch',
  });
  assert(
    typeof created.groupId === 'string' && created.groupId,
    'Group creation outcome unknown; inspect groups before retrying.'
  );
  return created.groupId;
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
        error:
          'Membership outcome unconfirmed; inspect before recovery: ' +
          (error instanceof Error ? error.message : String(error)),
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
