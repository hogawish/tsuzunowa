import type { AgentScopes } from '@colanode/server/lib/agent-keys';
import { config } from '@colanode/server/lib/config';

import { buildTestApp } from './app';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createSpaceNode,
  createUser,
  createWorkspace,
} from './seed';

type Method = 'GET' | 'POST' | 'PATCH' | 'PUT';

/** A workspace with an open and a closed Space, and keys for the open one. */
export const seedAgent = async (
  app: ReturnType<typeof buildTestApp>,
  /** The first two numbers of the addresses that this file sends from. */
  network: string
) => {
  // One key and one address may only send so many requests in a while.
  config.rateLimits.deviceApi = { limit: 10_000, window: 60 };
  let sent = 0;
  const nextAddress = () =>
    `${network}.${Math.floor(++sent / 250)}.${(sent % 250) + 1}`;

  const account = await createAccount();
  const workspace = await createWorkspace({ createdBy: account.id });
  const user = await createUser({
    workspaceId: workspace.id,
    account,
    role: 'owner',
  });
  const place = { workspaceId: workspace.id, userId: user.id };
  const space = await createSpaceNode(place);
  const hidden = await createSpaceNode(place);
  const device = await createDevice({ accountId: account.id });

  const issueToken = async (scopes: AgentScopes): Promise<string> => {
    const response = await app.inject({
      method: 'POST',
      url: '/client/v1/accounts/agent-keys',
      headers: buildAuthHeader(device.token),
      remoteAddress: nextAddress(),
      payload: {
        workspaceId: workspace.id,
        name: 'test',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        scopes,
        allowWorkspaceCreation: false,
        allowSpaceCreation: false,
      },
    });
    if (response.statusCode !== 201) throw new Error(response.body);
    return response.json().token;
  };
  const issue = async (scopes: AgentScopes) => {
    const headers = buildAuthHeader(await issueToken(scopes));
    return (method: Method, path: string, payload?: object) =>
      app.inject({
        method,
        url: `/agent/v1/workspaces/${workspace.id}/nodes/${path}`,
        headers,
        remoteAddress: nextAddress(),
        payload,
      });
  };
  return {
    workspaceId: workspace.id,
    userId: user.id,
    space,
    hidden,
    issueToken,
    write: await issue({ [space]: 'write' }),
    read: await issue({ [space]: 'read' }),
    everywhere: await issue({ [space]: 'write', [hidden]: 'write' }),
  };
};
