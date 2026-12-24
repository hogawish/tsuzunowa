import { expect, it, vi } from 'vitest';

import { UserRoleUpdateMutationHandler } from '@colanode/client/handlers/mutations/users/user-role-update';
import type { AppService } from '@colanode/client/services/app-service';

it('changes the role of another user in the workspace of the actor', async () => {
  const updated = { id: 'member', role: 'admin' };
  const patch = vi.fn(() => ({ json: async () => updated }));
  const upsert = vi.fn();
  const workspace = {
    workspaceId: 'workspace',
    account: { client: { patch } },
    users: { upsert },
  };
  // The app knows a workspace by the user that this device is signed in as.
  const app = {
    getWorkspace: (userId: string) =>
      userId === 'actor' ? workspace : undefined,
  } as unknown as AppService;

  await expect(
    new UserRoleUpdateMutationHandler(app).handleMutation({
      type: 'user.role.update',
      userId: 'actor',
      targetUserId: 'member',
      role: 'admin',
    })
  ).resolves.toEqual({ success: true });
  expect(patch).toHaveBeenCalledExactlyOnceWith(
    'v1/workspaces/workspace/users/member/role',
    { json: { role: 'admin' } }
  );
  expect(upsert).toHaveBeenCalledExactlyOnceWith(updated);
});
