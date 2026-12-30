import { randomUUID } from 'node:crypto';

import { sql } from 'kysely';
import { afterAll, expect, it, vi } from 'vitest';

import { AccountStatus, generateId, IdType } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { agentProvisioning } from '@colanode/server/data/migrations/00051-agent-provisioning';
import { config } from '@colanode/server/lib/config';
import { eventBus } from '@colanode/server/lib/event-bus';
import * as nodeLibrary from '@colanode/server/lib/nodes';
import { createNode } from '@colanode/server/lib/nodes';
import { jobService } from '@colanode/server/services/job-service';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();
afterAll(() => app.close());
const auth = async (accountId: string) =>
  buildAuthHeader((await createDevice({ accountId })).token);
const expiry = () => new Date(Date.now() + 3600000).toISOString();
const request = (
  headers: Record<string, string>,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  url: string,
  payload?: Record<string, unknown>
) => app.inject({ headers, method, url, payload, remoteAddress: '127.0.0.3' });
const keyPath = '/client/v1/accounts/agent-keys';
const workspaces = '/agent/v1/workspaces';

it('honors explicit creation capabilities, live membership and policy, and persists scoped nodes', async () => {
  const account = await createAccount();
  const client = await auth(account.id);
  const ws = await createWorkspace({ createdBy: account.id });
  const member = await createUser({
    workspaceId: ws.id,
    account,
    role: 'owner',
  });
  const space = await createSpaceNode({
    workspaceId: ws.id,
    userId: member.id,
  });
  const hidden = await createSpaceNode({
    workspaceId: ws.id,
    userId: member.id,
  });
  const unrelated = await createWorkspace({ createdBy: account.id });
  await createUser({ workspaceId: unrelated.id, account, role: 'owner' });
  const issue = async (write: boolean, creation: boolean) => {
    const response = await request(client, 'POST', keyPath, {
      workspaceId: ws.id,
      name: 'pilot',
      expiresAt: expiry(),
      scopes: { [space]: write ? 'write' : 'read' },
      allowWorkspaceCreation: creation,
      allowSpaceCreation: creation,
    });
    expect(response.statusCode).toBe(201);
    return response.json();
  };
  const read = await issue(false, false),
    write = await issue(true, true);
  const ro = buildAuthHeader(read.token),
    rw = buildAuthHeader(write.token);
  const managerAccount = await createAccount();
  await createUser({
    workspaceId: ws.id,
    account: managerAccount,
    role: 'admin',
  });
  const managerDevice = await auth(managerAccount.id);
  const managerIssued = await request(
    managerDevice,
    'POST',
    '/client/v1/accounts/agent-management-keys',
    { workspaceId: ws.id, name: 'Workspace manager', expiresAt: expiry() }
  );
  expect(managerIssued.statusCode).toBe(201);
  const manager = buildAuthHeader(managerIssued.json().token);
  const managedKeyPath =
    '/agent/v1/administration/workspaces/' + ws.id + '/keys/' + write.id;
  const create = (
    headers: Record<string, string>,
    workspaceId: string,
    parentId: string,
    payload: Record<string, unknown>
  ) =>
    request(
      headers,
      'POST',
      `${workspaces}/${workspaceId}/nodes/${parentId}/children`,
      payload
    );
  expect(
    (await request(ro, 'POST', workspaces, { name: 'denied' })).statusCode
  ).toBe(403);
  expect(
    (
      await request(ro, 'POST', `${workspaces}/${ws.id}/spaces`, {
        name: 'denied',
      })
    ).statusCode
  ).toBe(403);
  expect(
    (await create(ro, ws.id, space, { type: 'page', name: 'denied' }))
      .statusCode
  ).toBe(403);
  expect(
    (await create(rw, ws.id, hidden, { type: 'page', name: 'denied' }))
      .statusCode
  ).toBe(403);
  for (const [headers, parentId] of [
    [ro, space],
    [rw, hidden],
  ] as const) {
    expect(
      (
        await create(headers, ws.id, parentId, {
          type: 'database',
          name: 'denied database',
        })
      ).statusCode
    ).toBe(403);
    expect(
      await database
        .selectFrom('nodes')
        .select('id')
        .where('workspace_id', '=', ws.id)
        .where('root_id', '=', parentId)
        .where('type', 'in', ['database', 'database_view'])
        .execute()
    ).toEqual([]);
  }
  expect(
    (
      await request(rw, 'POST', `${workspaces}/${unrelated.id}/spaces`, {
        name: 'denied',
      })
    ).statusCode
  ).toBe(403);
  const before = config.workspace.creation;
  const allowlist = config.workspace.allowedCreatorAccountIds;
  try {
    config.workspace.creation = 'allowlist';
    config.workspace.allowedCreatorAccountIds = [];
    expect(
      (
        await request(rw, 'POST', workspaces, {
          name: 'blocked by policy',
          kind: 'team',
        })
      ).statusCode
    ).toBe(403);
    config.workspace.allowedCreatorAccountIds = [account.id];
    const created = await request(rw, 'POST', workspaces, {
      name: 'Agent test Workspace',
      kind: 'team',
    });
    expect(created.statusCode, created.body).toBe(201);
    const newWs = created.json().id;
    const list = await request(rw, 'GET', workspaces);
    expect(list.json().workspaces.map((w: { id: string }) => w.id)).toEqual([
      ws.id,
      newWs,
    ]);
    const home = await request(rw, 'GET', `${workspaces}/${newWs}/spaces`);
    expect(home.json()).toHaveLength(1);
    const newSpace = await request(
      rw,
      'POST',
      `${workspaces}/${newWs}/spaces`,
      { name: 'Agent test Space' }
    );
    expect(newSpace.statusCode, newSpace.body).toBe(201);
    const root = newSpace.json().id;
    const page = await create(rw, newWs, root, {
      type: 'page',
      name: 'Wiki page',
    });
    expect(page.statusCode, page.body).toBe(201);
    const pageId = page.json().id;
    const nodePath = `${workspaces}/${newWs}/nodes/${pageId}`;
    const renamed = await request(rw, 'PATCH', nodePath + '/name', {
      name: 'Renamed Wiki',
      expectedRevision: page.json().revision,
    });
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect((await request(rw, 'GET', nodePath)).json().name).toBe(
      'Renamed Wiki'
    );
    expect(
      (
        await request(rw, 'PATCH', nodePath + '/name', {
          name: 'Stale edit',
          expectedRevision: page.json().revision,
        })
      ).statusCode
    ).toBe(409);
    const appended = await request(rw, 'POST', nodePath + '/body/append', {
      text: 'original',
      expectedRevision: null,
    });
    expect(appended.statusCode, appended.body).toBe(200);
    const initial = (await request(rw, 'GET', nodePath + '/body')).json();
    const blockId = Object.keys(initial.content.blocks)[0]!;
    const update = await request(
      rw,
      'PATCH',
      nodePath + '/body/paragraphs/' + blockId,
      { text: 'updated', expectedRevision: initial.revision }
    );
    expect(update.statusCode, update.body).toBe(200);
    expect((await request(rw, 'GET', nodePath + '/body')).body).toContain(
      'updated'
    );
    const folder = await create(rw, newWs, root, {
      type: 'folder',
      name: 'Folder',
    });
    expect(folder.statusCode, folder.body).toBe(201);
    const db = await create(rw, newWs, folder.json().id, {
      type: 'database',
      name: 'DB',
      textFields: ['Notes'],
    });
    expect(db.statusCode, db.body).toBe(201);
    const dbId = db.json().id;
    const dbData = (
      await request(rw, 'GET', `${workspaces}/${newWs}/nodes/${dbId}`)
    ).json();
    const fieldId = Object.keys(dbData.fields)[0]!;
    expect(dbData.fields[fieldId]).toMatchObject({
      type: 'text',
      name: 'Notes',
    });
    const views = await database
      .selectFrom('nodes')
      .select(['id', 'root_id', 'created_by', 'attributes', 'revision'])
      .where('workspace_id', '=', newWs)
      .where('parent_id', '=', dbId)
      .where('type', '=', 'database_view')
      .execute();
    expect(views).toHaveLength(1);
    expect(views[0]).toMatchObject({
      root_id: root,
      attributes: {
        type: 'database_view',
        parentId: dbId,
        name: 'Default',
        layout: 'table',
        index: expect.any(String),
      },
    });
    expect(
      await database
        .selectFrom('node_updates')
        .select(['root_id', 'created_by', 'revision'])
        .where('workspace_id', '=', newWs)
        .where('node_id', '=', views[0]!.id)
        .execute()
    ).toEqual([
      {
        root_id: root,
        created_by: views[0]!.created_by,
        revision: views[0]!.revision,
      },
    ]);
    expect(
      (
        await create(rw, newWs, dbId, {
          type: 'record',
          name: 'bad',
          fields: { [generateId(IdType.Field)]: 'bad' },
        })
      ).statusCode
    ).toBe(403);
    const record = await create(rw, newWs, dbId, {
      type: 'record',
      name: 'Entry',
      fields: { [fieldId]: 'text field value' },
    });
    expect(record.statusCode, record.body).toBe(201);
    expect(
      (
        await request(
          rw,
          'GET',
          `${workspaces}/${newWs}/nodes/${record.json().id}`
        )
      ).body
    ).toContain('text field value');
    expect((await request(ro, 'GET', nodePath)).statusCode).toBe(404);
    const keyEdit = {
      name: write.name,
      scopes: { [space]: 'write' },
      expiresAt: write.expires_at,
    };
    const localEdit = await request(manager, 'PATCH', managedKeyPath, keyEdit);
    expect(localEdit.statusCode, localEdit.body).toBe(200);
    expect(localEdit.body).not.toContain(newWs);
    expect(localEdit.body).not.toContain(root);
    expect(localEdit.json().allow_workspace_creation).toBe(false);
    expect(localEdit.json().created_workspace_scopes).toEqual({});
    expect(
      (
        await request(manager, 'PATCH', managedKeyPath, {
          ...keyEdit,
          expiresAt: new Date(
            Date.parse(write.expires_at) + 3600000
          ).toISOString(),
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await request(manager, 'PATCH', managedKeyPath, {
          ...keyEdit,
          name: 'global rename',
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await request(manager, 'PATCH', managedKeyPath, {
          ...keyEdit,
          allowSpaceCreation: false,
        })
      ).statusCode
    ).toBe(403);
    const second = await request(rw, 'POST', workspaces, {
      name: 'Second generated Workspace',
      kind: 'team',
    });
    expect(second.statusCode).toBe(201);
    const secondId = second.json().id;
    expect(
      (
        await request(
          client,
          'DELETE',
          `/client/v1/workspaces/${secondId}/agent-keys/${write.id}`
        )
      ).statusCode
    ).toBe(204);
    expect(
      (await request(rw, 'GET', `${workspaces}/${secondId}/spaces`)).statusCode
    ).toBe(403);
    expect(
      (await request(rw, 'GET', `${workspaces}/${ws.id}/spaces`)).statusCode
    ).toBe(200);
    expect((await request(manager, 'DELETE', managedKeyPath)).statusCode).toBe(
      204
    );
    expect(
      (await request(rw, 'GET', `${workspaces}/${ws.id}/spaces`)).statusCode
    ).toBe(403);
    expect((await request(rw, 'GET', nodePath)).statusCode).toBe(200);
    const fallback = await request(rw, 'GET', '/agent/v1/session');
    expect(fallback.json()).toEqual({
      keyId: write.id,
      workspaceId: newWs,
      accountId: account.id,
      userId: created.json().user.id,
    });
    expect(
      (await request(rw, 'GET', workspaces))
        .json()
        .workspaces.map((w: { id: string }) => w.id)
    ).toEqual([newWs]);
    expect(
      (await request(client, 'PATCH', keyPath + '/' + write.id, keyEdit))
        .statusCode
    ).toBe(403);
    const localList = await request(
      managerDevice,
      'GET',
      `/client/v1/workspaces/${ws.id}/agent-keys`
    );
    expect(
      localList.json().find((k: { id: string }) => k.id === write.id).revoked_at
    ).not.toBeNull();
    const related = `/client/v1/workspaces/${newWs}/agent-keys`;
    expect((await request(client, 'GET', related)).json()[0].workspace_id).toBe(
      newWs
    );
    expect(
      (await request(client, 'DELETE', related + '/' + write.id)).statusCode
    ).toBe(204);
    expect((await request(rw, 'GET', nodePath)).statusCode).toBe(404);
    const creationSession = await request(rw, 'GET', '/agent/v1/session');
    expect(creationSession.json()).toEqual({
      keyId: write.id,
      workspaceId: null,
      accountId: account.id,
      userId: null,
    });
    expect(
      (await request(rw, 'GET', `${workspaces}/${ws.id}/spaces`)).statusCode
    ).toBe(403);
    expect(
      (await request(client, 'DELETE', keyPath + '/' + write.id)).statusCode
    ).toBe(204);
    expect(
      (await request(rw, 'POST', workspaces, { name: 'revoked' })).statusCode
    ).toBe(403);
  } finally {
    config.workspace.creation = before;
    config.workspace.allowedCreatorAccountIds = allowlist;
  }
});

it('rolls back the database and its creation event when the default view cannot be saved', async () => {
  const account = await createAccount();
  const client = await auth(account.id);
  const workspace = await createWorkspace({ createdBy: account.id });
  const member = await createUser({
    workspaceId: workspace.id,
    account,
    role: 'owner',
  });
  const space = await createSpaceNode({
    workspaceId: workspace.id,
    userId: member.id,
  });
  const issue = await request(client, 'POST', keyPath, {
    workspaceId: workspace.id,
    name: 'database creation',
    expiresAt: expiry(),
    scopes: { [space]: 'write' },
  });
  expect(issue.statusCode).toBe(201);
  const headers = buildAuthHeader(issue.json().token);
  const path = `${workspaces}/${workspace.id}/nodes/${space}/children`;
  const beforeUpdates = await database
    .selectFrom('node_updates')
    .select('id')
    .where('workspace_id', '=', workspace.id)
    .execute();
  const original = nodeLibrary.persistNodeCreation;
  const persist = vi.spyOn(nodeLibrary, 'persistNodeCreation');
  // Allow the database insert, then fail the view insert in the same transaction.
  persist.mockImplementationOnce(original);
  persist.mockRejectedValueOnce(new Error('Synthetic view creation failure'));
  const publish = vi.spyOn(eventBus, 'publish');
  try {
    const failed = await request(headers, 'POST', path, {
      type: 'database',
      name: 'rolled back database',
      textFields: ['Notes'],
    });
    expect(failed.statusCode).toBe(500);
    expect(
      persist.mock.calls.map(([, input]) => input.attributes.type)
    ).toEqual(['database', 'database_view']);
    expect(
      await database
        .selectFrom('nodes')
        .select('id')
        .where('workspace_id', '=', workspace.id)
        .where('type', 'in', ['database', 'database_view'])
        .execute()
    ).toEqual([]);
    expect(
      await database
        .selectFrom('node_updates')
        .select('id')
        .where('workspace_id', '=', workspace.id)
        .execute()
    ).toEqual(beforeUpdates);
    expect(publish.mock.calls).toEqual([]);
  } finally {
    persist.mockRestore();
    publish.mockRestore();
  }
  const retried = await request(headers, 'POST', path, {
    type: 'database',
    name: 'rolled back database',
    textFields: ['Notes'],
  });
  expect(retried.statusCode).toBe(201);
  expect(
    await database
      .selectFrom('nodes')
      .select('id')
      .where('workspace_id', '=', workspace.id)
      .where('parent_id', '=', retried.json().id)
      .where('type', '=', 'database_view')
      .execute()
  ).toHaveLength(1);
});

it('revokes locally restricted credentials during a rollback to a schema without scope markers', async () => {
  const schema = 'agent_rollback_' + randomUUID().replaceAll('-', '');
  await database.transaction().execute(async (tx) => {
    await tx.schema.createSchema(schema).execute();
    await sql`SET LOCAL search_path TO ${sql.id(schema)}`.execute(tx);
    await sql`CREATE TABLE users (account_id varchar(30),workspace_id varchar(30),status integer,role text)`.execute(
      tx
    );
    await sql`INSERT INTO users VALUES ('a','w',1,'collaborator'),('b','w',1,'collaborator'),('c','w',1,'collaborator')`.execute(
      tx
    );
    await sql`CREATE TABLE agent_keys (id uuid PRIMARY KEY, account_id varchar(30),workspace_id varchar(30),revoked_at timestamptz)`.execute(
      tx
    );
    await sql`CREATE TABLE agent_management_keys (id uuid PRIMARY KEY, account_id varchar(30),workspace_id varchar(30), revoked_at timestamptz)`.execute(
      tx
    );
    const restricted = randomUUID(),
      unrelated = randomUUID(),
      memberKey = randomUUID(),
      accessKey = randomUUID(),
      staleContent = randomUUID(),
      staleManagement = randomUUID();
    await sql`INSERT INTO agent_keys (id,account_id,workspace_id) VALUES (${restricted},'a','w'),(${unrelated},'b','w'),(${staleContent},'c','w')`.execute(
      tx
    );
    await sql`INSERT INTO agent_management_keys (id,account_id,workspace_id) VALUES (${memberKey},'a','w'),(${accessKey},'b','w'),(${staleManagement},'c','w')`.execute(
      tx
    );
    await agentProvisioning.up(tx);
    await sql`UPDATE agent_keys SET primary_scope_revoked_at=now() WHERE id=${restricted}`.execute(
      tx
    );
    await sql`UPDATE agent_management_keys SET purpose='membership',membership_grant_id=${randomUUID()} WHERE id=${memberKey}`.execute(
      tx
    );
    await sql`UPDATE users SET status=2,role='none' WHERE account_id='c'`.execute(
      tx
    );
    await sql`UPDATE users SET status=1,role='collaborator' WHERE account_id='c'`.execute(
      tx
    );
    await agentProvisioning.down!(tx);
    const oldContent = await sql<{
      id: string;
    }>`SELECT id FROM agent_keys WHERE revoked_at IS NULL`.execute(tx);
    const oldManagement = await sql<{
      id: string;
    }>`SELECT id FROM agent_management_keys WHERE revoked_at IS NULL`.execute(
      tx
    );
    expect(oldContent.rows.map((row) => row.id)).toEqual([unrelated]);
    expect(oldManagement.rows.map((row) => row.id)).toEqual([accessKey]);
    await tx.schema.dropSchema(schema).cascade().execute();
  });
});

it('delegates invitation and member management without content, key issuance, or server approval authority', async () => {
  const owner = await createAccount(),
    manager = await createAccount(),
    target = await createAccount(),
    operator = await createAccount();
  const ws = await createWorkspace({ createdBy: owner.id });
  const other = await createWorkspace({ createdBy: owner.id });
  const ownerUser = await createUser({
    workspaceId: ws.id,
    account: owner,
    role: 'owner',
  });
  const managerUser = await createUser({
    workspaceId: ws.id,
    account: manager,
    role: 'collaborator',
  });
  const targetUser = await createUser({
    workspaceId: ws.id,
    account: target,
    role: 'guest',
  });
  const space = await createSpaceNode({
    workspaceId: ws.id,
    userId: ownerUser.id,
  });
  const hidden = await createSpaceNode({
    workspaceId: ws.id,
    userId: ownerUser.id,
  });
  const targetSpace = await createSpaceNode({
    workspaceId: ws.id,
    userId: targetUser.id,
  });
  const publicSpace = generateId(IdType.Space);
  expect(
    await createNode({
      nodeId: publicSpace,
      rootId: publicSpace,
      workspaceId: ws.id,
      userId: ownerUser.id,
      attributes: {
        type: 'space',
        name: 'Public Space fixture',
        visibility: 'public',
        collaborators: { [ownerUser.id]: 'admin' },
      },
    })
  ).toBe(true);
  const mgr = await auth(manager.id),
    own = await auth(owner.id),
    op = await auth(operator.id);
  const grants =
    '/client/v1/accounts/server-administration/agent-membership-delegations';
  const management = '/client/v1/accounts/agent-management-keys';
  const grant = {
    accountId: manager.id,
    workspaceId: ws.id,
    enabled: true,
    managedSpaceIds: [space, targetSpace, publicSpace],
  };
  const issue = () =>
    request(mgr, 'POST', management, {
      name: 'invite manager',
      workspaceId: ws.id,
      purpose: 'membership',
      expiresAt: expiry(),
    });
  const previous = config.administration.operatorAccountIds;
  const jobs = vi.spyOn(jobService, 'addJob').mockResolvedValue(undefined);
  config.administration.operatorAccountIds = [operator.id];
  try {
    expect((await request(own, 'PUT', grants, grant)).statusCode).toBe(403);
    expect((await issue()).statusCode).toBe(403);
    expect(
      (await request(op, 'PUT', grants, { ...grant, managedSpaceIds: [] }))
        .statusCode
    ).toBe(200);
    const initialKey = buildAuthHeader((await issue()).json().token);
    const base = '/agent/v1/administration/workspaces/' + ws.id;
    expect((await request(initialKey, 'GET', base + '/spaces')).json()).toEqual(
      []
    );
    expect(
      (
        await request(
          initialKey,
          'PATCH',
          base + '/spaces/' + publicSpace + '/members/' + targetUser.id,
          { role: 'admin' }
        )
      ).statusCode
    ).toBe(403);
    expect(
      (
        await request(
          initialKey,
          'PATCH',
          base + '/spaces/' + space + '/members/' + targetUser.id,
          { role: 'admin' }
        )
      ).statusCode
    ).toBe(403);
    expect((await request(op, 'PUT', grants, grant)).statusCode).toBe(200);
    expect(
      (await request(initialKey, 'GET', base + '/invitations')).statusCode
    ).toBe(403);
    const issued = await issue();
    expect(issued.statusCode, issued.body).toBe(201);
    const key = buildAuthHeader(issued.json().token);
    const listed = (await request(key, 'GET', base + '/spaces')).json();
    expect(listed.map((row: { id: string }) => row.id).sort()).toEqual(
      [space, targetSpace, publicSpace].sort()
    );
    expect(
      (
        await request(
          key,
          'PATCH',
          base + '/spaces/' + publicSpace + '/members/' + targetUser.id,
          { role: 'editor' }
        )
      ).statusCode
    ).toBe(204);
    const ownedByManager = await createSpaceNode({
      workspaceId: ws.id,
      userId: managerUser.id,
    });
    expect(
      (await request(key, 'GET', base + '/spaces'))
        .json()
        .some((row: { id: string }) => row.id === ownedByManager)
    ).toBe(true);
    expect(
      (
        await request(
          key,
          'PATCH',
          base + '/spaces/' + ownedByManager + '/members/' + targetUser.id,
          { role: 'viewer' }
        )
      ).statusCode
    ).toBe(204);
    expect(
      (
        await request(
          key,
          'PATCH',
          base + '/spaces/' + hidden + '/members/' + targetUser.id,
          { role: 'admin' }
        )
      ).statusCode
    ).toBe(403);
    expect((await request(key, 'GET', base + '/keys')).statusCode).toBe(403);
    expect(
      (await request(key, 'GET', `${workspaces}/${ws.id}/nodes/${space}`))
        .statusCode
    ).toBe(404);
    expect(
      (
        await request(
          key,
          'GET',
          '/agent/v1/administration/workspaces/' + other.id + '/invitations'
        )
      ).statusCode
    ).toBe(403);
    expect((await request(key, 'GET', grants)).statusCode).toBe(401);
    const email = `invite-${generateId(IdType.Account)}@example.com`;
    const invitation = await request(key, 'POST', base + '/invitations', {
      email,
      role: 'guest',
    });
    expect(invitation.statusCode, invitation.body).toBe(201);
    const invited = invitation.json();
    const account = await database
      .selectFrom('accounts')
      .select('status')
      .where('id', '=', invited.accountId)
      .executeTakeFirstOrThrow();
    expect(account.status).toBe(AccountStatus.Pending);
    expect(
      (
        await request(
          mgr,
          'GET',
          '/client/v1/accounts/server-administration/account-approvals'
        )
      ).statusCode
    ).not.toBe(200);
    expect(
      (
        await request(
          key,
          'POST',
          base + '/invitations/' + invited.id + '/resend'
        )
      ).statusCode
    ).toBe(204);
    expect(
      (await request(key, 'DELETE', base + '/invitations/' + invited.id))
        .statusCode
    ).toBe(204);
    expect(
      (
        await request(key, 'POST', base + '/invitations', {
          email,
          role: 'collaborator',
        })
      ).json().id
    ).toBe(invited.id);
    expect(
      (
        await request(
          key,
          'PATCH',
          base + '/users/' + targetUser.id + '/role',
          { role: 'collaborator' }
        )
      ).statusCode
    ).toBe(200);
    expect(
      (
        await request(
          key,
          'PATCH',
          base + '/users/' + targetUser.id + '/role',
          { role: 'admin' }
        )
      ).statusCode
    ).toBe(403);
    expect(
      (
        await request(key, 'PATCH', base + '/users/' + ownerUser.id + '/role', {
          role: 'none',
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await request(
          key,
          'PATCH',
          base + '/users/' + targetUser.id + '/role',
          { role: 'owner' }
        )
      ).statusCode
    ).toBe(400);
    const acl = base + '/spaces/' + space + '/members/';
    expect(
      (await request(key, 'PATCH', acl + managerUser.id, { role: 'admin' }))
        .statusCode
    ).toBe(403);
    expect(
      (await request(key, 'PATCH', acl + targetUser.id, { role: 'editor' }))
        .statusCode
    ).toBe(204);
    expect(
      (await request(key, 'GET', base + '/spaces'))
        .json()
        .find((row: { id: string }) => row.id === space).collaborators[
        targetUser.id
      ]
    ).toBe('editor');
    expect(
      (
        await request(
          key,
          'PATCH',
          base + '/users/' + targetUser.id + '/role',
          { role: 'none' }
        )
      ).statusCode
    ).toBe(403);
    // Existing normal Workspace owner can grant/restore access; an old scoped
    // credential or membership delegation cannot survive a removal/rejoin.
    const ownerManagerIssued = await request(own, 'POST', management, {
      workspaceId: ws.id,
      name: 'owner access manager',
      expiresAt: expiry(),
    });
    const ownerManager = buildAuthHeader(ownerManagerIssued.json().token);
    expect(
      (
        await request(
          ownerManager,
          'PATCH',
          base + '/spaces/' + hidden + '/members/' + targetUser.id,
          { role: 'viewer' }
        )
      ).statusCode
    ).toBe(204);
    const targetDevice = await auth(target.id);
    const targetIssue = () =>
      request(targetDevice, 'POST', keyPath, {
        workspaceId: ws.id,
        name: 'target scoped',
        scopes: { [hidden]: 'read' },
        expiresAt: expiry(),
      });
    const targetOld = buildAuthHeader((await targetIssue()).json().token);
    const normalRole = (userId: string, role: string) =>
      request(
        own,
        'PATCH',
        `/client/v1/workspaces/${ws.id}/users/${userId}/role`,
        { role, restoreAccess: true }
      );
    expect((await normalRole(targetUser.id, 'none')).statusCode).toBe(200);
    expect(
      (
        await request(key, 'POST', base + '/invitations', {
          email: target.email,
          role: 'collaborator',
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await request(
          key,
          'PATCH',
          base + '/users/' + targetUser.id + '/role',
          { role: 'collaborator' }
        )
      ).statusCode
    ).toBe(403);
    expect((await normalRole(targetUser.id, 'collaborator')).statusCode).toBe(
      200
    );
    expect(
      (
        await request(
          targetOld,
          'GET',
          `${workspaces}/${ws.id}/nodes/${hidden}`
        )
      ).statusCode
    ).toBe(404);
    const targetNew = buildAuthHeader((await targetIssue()).json().token);
    expect(
      (
        await request(
          targetNew,
          'GET',
          `${workspaces}/${ws.id}/nodes/${hidden}`
        )
      ).statusCode
    ).toBe(200);
    expect((await normalRole(managerUser.id, 'none')).statusCode).toBe(200);
    expect((await normalRole(managerUser.id, 'collaborator')).statusCode).toBe(
      200
    );
    expect((await request(key, 'GET', base + '/invitations')).statusCode).toBe(
      403
    );
    expect((await issue()).statusCode).toBe(403);
    expect(
      (await request(op, 'GET', grants))
        .json()
        .find((g: { account_id: string }) => g.account_id === manager.id)
        .enabled
    ).toBe(false);
    expect((await request(op, 'PUT', grants, grant)).statusCode).toBe(200);
    const renewed = buildAuthHeader((await issue()).json().token);
    expect(
      (await request(renewed, 'GET', base + '/invitations')).statusCode
    ).toBe(200);
    expect(
      (
        await request(
          renewed,
          'PATCH',
          base + '/spaces/' + targetSpace + '/members/' + targetUser.id,
          { role: 'editor' }
        )
      ).statusCode
    ).toBe(403);
    expect(
      (await request(op, 'PUT', grants, { ...grant, enabled: false }))
        .statusCode
    ).toBe(200);
    expect(
      (await request(renewed, 'GET', base + '/invitations')).statusCode
    ).toBe(403);
    expect((await request(op, 'PUT', grants, grant)).statusCode).toBe(200);
    expect(
      (await request(renewed, 'GET', base + '/invitations')).statusCode
    ).toBe(403);
    const reissued = await issue();
    expect(reissued.statusCode).toBe(201);
    expect(
      (
        await request(
          buildAuthHeader(reissued.json().token),
          'GET',
          base + '/invitations'
        )
      ).statusCode
    ).toBe(200);
  } finally {
    config.administration.operatorAccountIds = previous;
    jobs.mockRestore();
  }
});
