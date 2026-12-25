import { expect } from 'vitest';

import type { WorkspaceRole } from '@colanode/core';
import { database } from '@colanode/server/data/database';

import type { buildTestApp } from './app';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createUser,
  createWorkspace,
} from './seed';

// Other test files may write to the same database meanwhile. Only entries
// about these accounts and workspaces belong to the current file.
const watched = new Set<string | null>();
export const watch = (id: string) => {
  watched.add(id);
  return id;
};

export const signIn = async (accountId: string) =>
  buildAuthHeader((await createDevice({ accountId: watch(accountId) })).token);

/** A workspace with one signed-in person of each role. */
export const createTeam = async <R extends WorkspaceRole>(
  roles: readonly R[]
) => {
  const founder = await createAccount();
  const workspace = await createWorkspace({ createdBy: founder.id });
  watch(workspace.id);
  const people = {} as Record<
    R,
    {
      account: typeof founder;
      userId: string;
      headers: Record<string, string>;
    }
  >;
  for (const role of roles) {
    const account = await createAccount({ name: `The ${role}` });
    const user = await createUser({
      workspaceId: workspace.id,
      account,
      role: role as 'owner',
    });
    people[role] = {
      account,
      userId: user.id,
      headers: await signIn(account.id),
    };
  }
  return { workspaceId: workspace.id, people };
};

/** Performs one change and returns the entries that it left. */
export const recordedBy = async (change: () => Promise<unknown>) => {
  const latest = async () =>
    (
      await database
        .selectFrom('access_history')
        .select((eb) => eb.fn.max('sequence').as('sequence'))
        .executeTakeFirstOrThrow()
    ).sequence ?? '0';
  const before = await latest();
  await change();
  const rows = await database
    .selectFrom('access_history')
    .selectAll()
    .where('sequence', '>', before)
    .orderBy('sequence')
    .execute();
  return rows
    .filter((row) =>
      [row.workspace_id, row.actor_account_id, row.subject_account_id].some(
        (id) => id !== null && watched.has(id)
      )
    )
    .map(({ sequence: _, occurred_at: __, ...row }) => row);
};

let sent = 0;
export const createRequest =
  (app: ReturnType<typeof buildTestApp>, network: string) =>
  async (
    headers: Record<string, string>,
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    url: string,
    payload?: object,
    /** By default, any success. */
    expected?: number
  ) => {
    // One address may only send so many requests in a while.
    const remoteAddress = `${network}.${Math.floor(++sent / 250)}.${(sent % 250) + 1}`;
    const response = await app.inject({
      method,
      url,
      headers,
      remoteAddress,
      payload,
    });
    const detail = `${method} ${url} ${response.body.slice(0, 300)}`;
    if (expected) expect(response.statusCode, detail).toBe(expected);
    else expect(response.statusCode, detail).toBeLessThan(300);
    return response;
  };
