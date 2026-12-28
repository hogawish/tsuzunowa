import { afterAll, expect, it } from 'vitest';

import { generateId, IdType } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';
import { createDocument } from '@colanode/server/lib/documents';
import { createNode } from '@colanode/server/lib/nodes';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createFileNode,
  createPageNode,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();
afterAll(() => app.close());

it('keeps two keys independent, enforces live scope, and saves allowed edits', async () => {
  const account = await createAccount();
  const workspace = await createWorkspace({ createdBy: account.id });
  const other = await createWorkspace({ createdBy: account.id });
  const user = await createUser({
    account,
    workspaceId: workspace.id,
    role: 'owner',
  });
  const otherUser = await createUser({
    account,
    workspaceId: other.id,
    role: 'owner',
  });
  const { token } = await createDevice({ accountId: account.id });
  const headers = buildAuthHeader(token);
  const spaceA = await createSpaceNode({
    workspaceId: workspace.id,
    userId: user.id,
    name: 'A',
  });
  const spaceB = await createSpaceNode({
    workspaceId: workspace.id,
    userId: user.id,
    name: 'B',
  });
  const spaceC = await createSpaceNode({
    workspaceId: other.id,
    userId: otherUser.id,
  });
  const makePage = (rootId: string, name: string) =>
    createPageNode({
      rootId,
      parentId: rootId,
      name,
      workspaceId: workspace.id,
      userId: user.id,
    });
  const pageA = await makePage(spaceA, 'Agent search A');
  const pageB = await makePage(spaceB, 'Agent search B');
  const pageC = await createPageNode({
    rootId: spaceC,
    parentId: spaceC,
    workspaceId: other.id,
    userId: otherUser.id,
  });
  const initial = await createDocument({
    nodeId: pageB,
    workspaceId: workspace.id,
    userId: user.id,
    content: {
      type: 'rich_text',
      blocks: {
        first: {
          id: 'first',
          parentId: pageB,
          type: 'paragraph',
          index: 'a0',
          content: [{ type: 'text', text: 'initial' }],
        },
      },
    },
  });
  expect(initial).not.toBeNull();

  const reference = await createDocument({
    nodeId: pageA,
    workspaceId: workspace.id,
    userId: user.id,
    content: {
      type: 'rich_text',
      blocks: {
        linked: {
          id: 'linked',
          parentId: pageA,
          index: 'a0',
          type: 'page',
          attrs: { sourceId: pageB, title: 'private cached reference title' },
        },
      },
    },
  });
  expect(reference).not.toBeNull();
  const management = '/client/v1/accounts/agent-keys';
  const expiry = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const issue = async (spaceId: string, access: 'read' | 'write') => {
    const response = await app.inject({
      method: 'POST',
      url: management,
      headers,
      payload: {
        workspaceId: workspace.id,
        name: access,
        expiresAt: expiry,
        scopes: { [spaceId]: access },
      },
    });
    expect(response.statusCode).toBe(201);
    const result = response.json();
    expect(result.token).toMatch(/^tzn_agent_/);
    expect(result.secret_hash).toBeUndefined();
    return result;
  };
  const read = await issue(spaceA, 'read');
  const write = await issue(spaceB, 'write');
  const a = buildAuthHeader(read.token);
  const b = buildAuthHeader(write.token);
  const base = '/agent/v1/workspaces/' + workspace.id;
  const path = (id: string) => '/nodes/' + id + '/body';
  const get = (auth: Record<string, string>, id: string) =>
    app.inject({ url: base + path(id), headers: auth });
  const append = (
    auth: Record<string, string>,
    id: string,
    revision: string | null
  ) =>
    app.inject({
      method: 'POST',
      url: base + path(id) + '/append',
      headers: auth,
      payload: { expectedRevision: revision, text: 'verified append' },
    });

  const allowedBody = await get(a, pageA);
  expect(allowedBody.statusCode).toBe(200);
  expect(allowedBody.body).not.toContain('private cached reference title');
  expect((await get(a, pageB)).statusCode).toBe(404);
  expect((await get(b, pageA)).statusCode).toBe(404);
  expect((await get(b, pageC)).statusCode).toBe(404);
  expect(
    (
      await app.inject({
        url: '/agent/v1/workspaces/' + other.id + '/nodes/' + pageC + '/body',
        headers: b,
      })
    ).statusCode
  ).toBe(404);
  expect((await append(a, pageA, null)).statusCode).toBe(403);
  expect((await append(b, pageA, null)).statusCode).toBe(403);
  expect((await app.inject({ url: management, headers: b })).statusCode).toBe(
    401
  );
  expect(
    (await app.inject({ url: base + '/spaces', headers })).statusCode
  ).toBe(403);
  expect(
    (
      await app.inject({
        url: base + '/nodes/' + spaceB + '/children',
        headers: a,
      })
    ).statusCode
  ).toBe(404);
  const search = await app.inject({
    method: 'POST',
    url: base + '/search',
    headers: a,
    payload: { q: 'Agent search' },
  });
  expect(search.statusCode).toBe(200);
  expect(search.json().items.map((item: { id: string }) => item.id)).toEqual([
    pageA,
  ]);
  const list = await app.inject({ url: management, headers });
  expect(list.statusCode).toBe(200);
  expect(list.json()).toHaveLength(2);
  expect(list.body).not.toContain(read.token);
  expect(list.body).not.toContain('secret_hash');
  const current = (await get(b, pageB)).json();
  const saved = await append(b, pageB, current.revision);
  expect(saved.statusCode).toBe(200);
  const actual = (await get(b, pageB)).json();
  expect(actual.revision).toBe(saved.json().revision);
  expect(JSON.stringify(actual.content)).toContain('verified append');
  expect(JSON.stringify(actual.content)).toContain('initial');
  expect((await append(b, pageB, current.revision)).statusCode).toBe(409);
  // Normal client fetch still sees the saved content.
  const normal = await app.inject({
    url:
      '/client/v1/workspaces/' +
      workspace.id +
      '/bodies/' +
      pageB +
      '/snapshot?view=content',
    headers,
  });
  expect(normal.statusCode).toBe(200);
  expect(normal.body).toContain('verified append');

  const databaseId = generateId(IdType.Database);
  const recordId = generateId(IdType.Record);
  const fieldId = generateId(IdType.Field);
  const context = {
    rootId: spaceB,
    workspaceId: workspace.id,
    userId: user.id,
  };
  expect(
    await createNode({
      ...context,
      nodeId: databaseId,
      attributes: {
        type: 'database',
        parentId: pageB,
        name: 'Database',
        fields: {
          [fieldId]: { id: fieldId, type: 'text', name: 'Note', index: 'a0' },
        },
      },
    })
  ).toBe(true);
  expect(
    await createNode({
      ...context,
      nodeId: recordId,
      attributes: {
        type: 'record',
        parentId: databaseId,
        databaseId,
        name: 'Record',
        fields: { [fieldId]: { type: 'text', value: 'original' } },
      },
    })
  ).toBe(true);
  const recordPath = base + '/nodes/' + recordId;
  expect((await app.inject({ url: recordPath, headers: a })).statusCode).toBe(
    404
  );
  const record = (await app.inject({ url: recordPath, headers: b })).json();
  expect(record.fields[fieldId].value).toBe('original');
  const savedRecord = await app.inject({
    method: 'PATCH',
    url: recordPath + '/record',
    headers: b,
    payload: {
      expectedRevision: record.revision,
      fields: { [fieldId]: 'updated' },
    },
  });
  expect(savedRecord.statusCode).toBe(200);
  expect(
    (await app.inject({ url: recordPath, headers: b })).json().fields[fieldId]
      .value
  ).toBe('updated');
  expect(
    (
      await app.inject({
        method: 'PATCH',
        url: recordPath + '/record',
        headers: a,
        payload: {
          expectedRevision: savedRecord.json().revision,
          name: 'denied',
        },
      })
    ).statusCode
  ).toBe(403);
  expect((await append(b, recordId, null)).statusCode).toBe(200);
  expect((await get(a, recordId)).statusCode).toBe(404);

  const fileId = await createFileNode({
    ...context,
    parentId: pageB,
    size: 4,
    name: 'synthetic.txt',
    extension: '.txt',
  });
  const upload = await app.inject({
    method: 'POST',
    url: '/client/v1/workspaces/' + workspace.id + '/files/' + fileId + '/tus',
    headers: { ...headers, 'Tus-Resumable': '1.0.0', 'Upload-Length': '4' },
  });
  expect([201, 204]).toContain(upload.statusCode);
  const location = upload.headers.location as string;
  const uploadPath = new URL(location, 'http://localhost').pathname;
  const completed = await app.inject({
    method: 'PATCH',
    url: uploadPath,
    headers: {
      ...headers,
      'Tus-Resumable': '1.0.0',
      'Upload-Offset': '0',
      'Content-Type': 'application/offset+octet-stream',
      'Content-Length': '4',
    },
    payload: Buffer.from('test'),
  });
  expect([200, 204]).toContain(completed.statusCode);
  expect(
    (await app.inject({ url: base + '/files/' + fileId, headers: a }))
      .statusCode
  ).toBe(404);
  const file = await app.inject({ url: base + '/files/' + fileId, headers: b });
  expect(file.statusCode).toBe(200);
  expect(file.body).toBe('test');
  expect(file.headers).toMatchObject({
    'content-type': 'application/octet-stream',
    'content-disposition':
      'attachment; filename="synthetic.txt"; filename*=UTF-8\'\'synthetic.txt',
    'x-content-type-options': 'nosniff',
  });
  expect(
    (
      await app.inject({
        method: 'POST',
        url: '/client/v1/sockets',
        headers: b,
      })
    ).statusCode
  ).toBe(401);

  const edited = await app.inject({
    method: 'PATCH',
    url: management + '/' + write.id,
    headers,
    payload: {
      name: 'read only',
      expiresAt: expiry,
      scopes: { [spaceB]: 'read' },
    },
  });
  expect(edited.statusCode).toBe(200);
  expect((await append(b, pageB, actual.revision)).statusCode).toBe(403);
  expect((await get(b, pageB)).statusCode).toBe(200);
  const revoked = await app.inject({
    method: 'DELETE',
    url: management + '/' + read.id,
    headers,
  });
  expect(revoked.statusCode).toBe(204);
  expect((await get(a, pageA)).statusCode).toBe(404);
  expect((await get(b, pageB)).statusCode).toBe(200);

  await database
    .updateTable('agent_keys')
    .set({ expires_at: new Date(0) })
    .where('id', '=', write.id)
    .execute();
  expect((await get(b, pageB)).statusCode).toBe(404);

  const live = await issue(spaceB, 'write');
  await database
    .updateTable('users')
    .set({ status: 2 })
    .where('id', '=', user.id)
    .execute();
  expect((await get(buildAuthHeader(live.token), pageB)).statusCode).toBe(404);
});

it('separates server operator and Workspace administrators from content access', async () => {
  const owner = await createAccount();
  const admin = await createAccount();
  const operator = await createAccount();
  const workspace = await createWorkspace({ createdBy: owner.id });
  const member = await createUser({
    account: owner,
    workspaceId: workspace.id,
    role: 'owner',
  });
  await createUser({
    account: admin,
    workspaceId: workspace.id,
    role: 'admin',
  });
  const space = await createSpaceNode({
    workspaceId: workspace.id,
    userId: member.id,
  });
  const page = await createPageNode({
    workspaceId: workspace.id,
    userId: member.id,
    rootId: space,
    parentId: space,
  });
  const auth = async (accountId: string) =>
    buildAuthHeader((await createDevice({ accountId })).token);
  const ownerHeaders = await auth(owner.id);
  const adminHeaders = await auth(admin.id);
  const operatorHeaders = await auth(operator.id);
  const management = '/client/v1/accounts/agent-keys';
  const payload = {
    workspaceId: workspace.id,
    name: 'test',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    scopes: { [space]: 'read' },
  };
  const issued = await app.inject({
    method: 'POST',
    url: management,
    headers: ownerHeaders,
    payload,
  });
  expect(issued.statusCode).toBe(201);
  const key = issued.json();
  expect(
    (
      await app.inject({
        method: 'POST',
        url: management,
        headers: adminHeaders,
        payload,
      })
    ).statusCode
  ).toBe(403);
  expect(
    (
      await app.inject({
        method: 'POST',
        url: management,
        headers: operatorHeaders,
        payload,
      })
    ).statusCode
  ).toBe(403);
  const server = '/client/v1/accounts/server-administration/agent-keys';
  expect(
    (await app.inject({ url: server, headers: adminHeaders })).statusCode
  ).toBe(403);
  const previous = config.administration.operatorAccountIds;
  config.administration.operatorAccountIds = [operator.id];
  try {
    const metadata = await app.inject({
      url: server,
      headers: operatorHeaders,
    });
    expect(metadata.statusCode).toBe(200);
    expect(metadata.body).not.toContain(key.token);
    expect(metadata.body).not.toContain('secret_hash');
    expect(
      (
        await app.inject({
          url:
            '/client/v1/workspaces/' +
            workspace.id +
            '/bodies/' +
            page +
            '/snapshot',
          headers: operatorHeaders,
        })
      ).statusCode
    ).toBe(403);
    const workspaceAdmin =
      '/client/v1/workspaces/' + workspace.id + '/agent-keys';
    expect(
      (await app.inject({ url: workspaceAdmin, headers: adminHeaders }))
        .statusCode
    ).toBe(200);
    const disable = await app.inject({
      method: 'PATCH',
      url: workspaceAdmin + '/policy',
      headers: adminHeaders,
      payload: { enabled: false },
    });
    expect(disable.statusCode).toBe(204);
    expect(
      (
        await app.inject({
          url: '/agent/v1/session',
          headers: buildAuthHeader(key.token),
        })
      ).statusCode
    ).toBe(403);
    const revoked = await app.inject({
      method: 'DELETE',
      url: server + '/' + key.id,
      headers: operatorHeaders,
    });
    expect(revoked.statusCode).toBe(204);
    const history = await app.inject({
      url: server + '/' + key.id + '/events',
      headers: operatorHeaders,
    });
    expect(history.body).toContain('revoked');
  } finally {
    config.administration.operatorAccountIds = previous;
  }
});
it('delegates access administration without exposing target keys or content', async () => {
  const owner = await createAccount();
  const memberAccount = await createAccount();
  const operator = await createAccount();
  const workspace = await createWorkspace({ createdBy: owner.id });
  const other = await createWorkspace({ createdBy: operator.id });
  const ownerUser = await createUser({
    account: owner,
    workspaceId: workspace.id,
    role: 'owner',
  });
  const member = await createUser({
    account: memberAccount,
    workspaceId: workspace.id,
    role: 'collaborator',
  });
  const space = await createSpaceNode({
    workspaceId: workspace.id,
    userId: ownerUser.id,
  });
  const page = await createPageNode({
    workspaceId: workspace.id,
    userId: ownerUser.id,
    rootId: space,
    parentId: space,
  });
  const auth = async (accountId: string) =>
    buildAuthHeader((await createDevice({ accountId })).token);
  const ownerHeaders = await auth(owner.id);
  const memberHeaders = await auth(memberAccount.id);
  const operatorHeaders = await auth(operator.id);
  const management = '/client/v1/accounts/agent-management-keys';
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const issueManagement = (
    headers: Record<string, string>,
    workspaceId: string | null
  ) =>
    app.inject({
      method: 'POST',
      url: management,
      headers,
      payload: { name: 'access manager', workspaceId, expiresAt },
    });
  expect((await issueManagement(memberHeaders, workspace.id)).statusCode).toBe(
    403
  );
  const response = await issueManagement(ownerHeaders, workspace.id);
  expect(response.statusCode).toBe(201);
  const managementKey = response.json();
  const manager = buildAuthHeader(managementKey.token);
  const admin = '/agent/v1/administration/workspaces/' + workspace.id;
  const body =
    '/agent/v1/workspaces/' + workspace.id + '/nodes/' + page + '/body';
  expect((await app.inject({ url: body, headers: manager })).statusCode).toBe(
    404
  );
  expect(
    (await app.inject({ url: management, headers: manager })).statusCode
  ).toBe(401);
  expect(
    (
      await app.inject({
        url: '/agent/v1/administration/workspaces/' + other.id + '/users',
        headers: manager,
      })
    ).statusCode
  ).toBe(403);
  expect(
    (
      await app.inject({
        method: 'PATCH',
        url: admin + '/users/' + ownerUser.id + '/role',
        headers: manager,
        payload: { role: 'admin' },
      })
    ).statusCode
  ).toBe(403);

  const issue = (headers: Record<string, string>) =>
    app.inject({
      method: 'POST',
      url: admin + '/keys',
      headers,
      payload: {
        accountId: memberAccount.id,
        name: 'delegated key',
        scopes: { [space]: 'read' },
        expiresAt,
      },
    });
  expect((await issue(manager)).statusCode).toBe(403);
  const access = await app.inject({
    method: 'PATCH',
    url: admin + '/spaces/' + space + '/members/' + member.id,
    headers: manager,
    payload: { role: 'viewer' },
  });
  expect(access.statusCode).toBe(204);
  const delegated = await issue(manager);
  expect(delegated.statusCode).toBe(201);
  const pending = delegated.json();
  expect(pending.claimed_at).toBeNull();
  expect(pending.token).toBeUndefined();
  expect(pending.secret_hash).toBeUndefined();

  const claimPath = '/client/v1/accounts/agent-keys/' + pending.id + '/claim';
  expect(
    (
      await app.inject({
        method: 'POST',
        url: claimPath,
        headers: ownerHeaders,
      })
    ).statusCode
  ).toBe(403);
  expect(
    (await app.inject({ method: 'POST', url: claimPath, headers: manager }))
      .statusCode
  ).toBe(401);
  const claim = await app.inject({
    method: 'POST',
    url: claimPath,
    headers: memberHeaders,
  });
  expect(claim.statusCode).toBe(200);
  expect(claim.json().token).toMatch(/^tzn_agent_/);
  const contentHeaders = buildAuthHeader(claim.json().token);
  expect(
    (await app.inject({ url: body, headers: contentHeaders })).statusCode
  ).toBe(200);
  expect(
    (await app.inject({ url: admin + '/users', headers: contentHeaders }))
      .statusCode
  ).toBe(403);
  expect(
    (
      await app.inject({
        method: 'POST',
        url: claimPath,
        headers: memberHeaders,
      })
    ).statusCode
  ).toBe(403);

  const previous = config.administration.operatorAccountIds;
  config.administration.operatorAccountIds = [operator.id];
  try {
    const serverKey = await issueManagement(operatorHeaders, null);
    expect(serverKey.statusCode).toBe(201);
    const global = buildAuthHeader(serverKey.json().token);
    expect(
      (
        await app.inject({
          url: '/agent/v1/administration/workspaces',
          headers: global,
        })
      ).statusCode
    ).toBe(200);
    expect((await app.inject({ url: body, headers: global })).statusCode).toBe(
      404
    );
    const serverIssued = await issue(global);
    expect(serverIssued.statusCode).toBe(201);
    expect(serverIssued.json().token).toBeUndefined();
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: admin + '/keys/' + pending.id,
          headers: global,
        })
      ).statusCode
    ).toBe(204);
    expect(
      (await app.inject({ url: body, headers: contentHeaders })).statusCode
    ).toBe(404);
    config.administration.operatorAccountIds = [];
    expect(
      (await app.inject({ url: admin + '/users', headers: global })).statusCode
    ).toBe(403);
  } finally {
    config.administration.operatorAccountIds = previous;
  }
  // Revoking the delegating Workspace role closes the management route too.
  await database
    .updateTable('users')
    .set({ role: 'collaborator' })
    .where('id', '=', ownerUser.id)
    .execute();
  expect(
    (await app.inject({ url: admin + '/users', headers: manager })).statusCode
  ).toBe(403);
});
