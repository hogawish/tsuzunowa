import { EventEmitter } from 'node:events';

import { afterAll, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';

import {
  extractNodeRole,
  generateId,
  IdType,
  type Node,
  type GroupAction,
  UserStatus,
  WorkspaceStatus,
  FileStatus,
  getNodeModel,
  MutationStatus,
  richTextContentSchema,
  type SynchronizerInputMessage,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import { createDocument } from '@colanode/server/lib/documents';
import {
  canSyncDocument,
  canSyncRoot,
  getUserSpaceGroupRoles,
} from '@colanode/server/lib/groups';
import { createNode, updateNode } from '@colanode/server/lib/nodes';
import { DocumentUpdateRouter } from '@colanode/server/services/document-update-router';
import { SocketConnection } from '@colanode/server/services/socket-connection';
import { DocumentUpdateSynchronizer } from '@colanode/server/synchronizers/document-updates';
import { NodeUpdatesSynchronizer } from '@colanode/server/synchronizers/node-updates';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createPageNode,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();
afterAll(() => app.close());

const fixture = async () => {
  const ownerAccount = await createAccount();
  const memberAccount = await createAccount();
  const workspace = await createWorkspace({ createdBy: ownerAccount.id });
  const owner = await createUser({
    workspaceId: workspace.id,
    account: ownerAccount,
    role: 'owner',
  });
  const member = await createUser({
    workspaceId: workspace.id,
    account: memberAccount,
    role: 'guest',
  });
  const ownerDevice = await createDevice({ accountId: ownerAccount.id });
  const memberDevice = await createDevice({ accountId: memberAccount.id });
  const ownerHeaders = buildAuthHeader(ownerDevice.token);
  const memberHeaders = buildAuthHeader(memberDevice.token);
  const base = `/client/v1/workspaces/${workspace.id}`;
  const manage = (action: GroupAction, headers = ownerHeaders) =>
    app.inject({
      method: 'POST',
      url: `${base}/groups/manage`,
      headers,
      payload: action,
    });
  const group = async (name: string) => {
    const response = await manage({ action: 'create', name, description: '' });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<{ groupId: string }>().groupId;
  };
  const read = (pageId: string) =>
    app.inject({
      method: 'GET',
      url: `${base}/page-shares/${pageId}`,
      headers: memberHeaders,
    });
  return {
    ownerAccount,
    memberAccount,
    workspace,
    owner,
    member,
    ownerDevice,
    memberDevice,
    ownerHeaders,
    memberHeaders,
    base,
    manage,
    group,
    read,
  };
};

describe('workspace groups', () => {
  it('marks saved documents during root resynchronization so the client can wait for their content', async () => {
    const f = await fixture();
    const space = await createSpaceNode({
      workspaceId: f.workspace.id,
      userId: f.owner.id,
    });
    const page = await createPageNode({
      workspaceId: f.workspace.id,
      userId: f.owner.id,
      rootId: space,
      parentId: space,
    });
    const empty = await createPageNode({
      workspaceId: f.workspace.id,
      userId: f.owner.id,
      rootId: space,
      parentId: space,
    });
    const blockId = generateId(IdType.Block);
    await createDocument({
      workspaceId: f.workspace.id,
      userId: f.owner.id,
      nodeId: page,
      content: {
        type: 'rich_text',
        blocks: {
          [blockId]: {
            id: blockId,
            parentId: page,
            index: 'a0',
            type: 'paragraph',
            content: [{ type: 'text', text: 'Single saved update' }],
          },
        },
      },
    });
    const sync = new NodeUpdatesSynchronizer(
      'saved-body',
      {
        userId: f.owner.id,
        workspaceId: f.workspace.id,
        accountId: f.ownerAccount.id,
        deviceId: f.ownerDevice.device.id,
      },
      { type: 'node.updates', rootId: space },
      '0'
    );
    const output = await sync.fetchData();
    expect(
      output?.items.find((item) => item.data.nodeId === page)?.data.hasDocument
    ).toBe(true);
    expect(
      output?.items.find((item) => item.data.nodeId === empty)?.data.hasDocument
    ).toBe(false);
  });
  it('applies group permissions to CRDT mutations, database reads, export and pending uploads', async () => {
    const f = await fixture();
    const space = await createSpaceNode({
      workspaceId: f.workspace.id,
      userId: f.owner.id,
    });
    const page = await createPageNode({
      workspaceId: f.workspace.id,
      userId: f.owner.id,
      rootId: space,
      parentId: space,
    });
    const groupId = await f.group('Production');
    await f.manage({
      action: 'member.add',
      groupId,
      targetUserId: f.member.id,
    });
    await f.manage({
      action: 'grant.set',
      groupId,
      targetId: space,
      role: 'viewer',
    });
    const createChild = async () => {
      const nodeId = generateId(IdType.Page);
      const state = new YDoc();
      state.update(getNodeModel('page').attributesSchema, {
        type: 'page',
        parentId: space,
        name: 'Group-created child',
      });
      const response = await app.inject({
        method: 'POST',
        url: `${f.base}/mutations/`,
        headers: f.memberHeaders,
        payload: {
          mutations: [
            {
              id: generateId(IdType.Mutation),
              type: 'node.create',
              createdAt: new Date().toISOString(),
              data: {
                nodeId,
                updateId: generateId(IdType.Update),
                createdAt: new Date().toISOString(),
                data: encodeState(state.getState()),
              },
            },
          ],
        },
      });
      return { response, nodeId };
    };
    expect((await createChild()).response.json().results[0].status).toBe(403);
    const document = new YDoc();
    const blockId = generateId(IdType.Block);
    const delta = document.update(richTextContentSchema, {
      type: 'rich_text',
      blocks: {
        [blockId]: {
          id: blockId,
          parentId: page,
          index: 'a0',
          type: 'paragraph',
          content: [{ type: 'text', text: 'Group editor body' }],
        },
      },
    });
    expect(delta).not.toBeNull();
    const submitBody = async () => {
      const createdAt = new Date().toISOString();
      const response = await app.inject({
        method: 'POST',
        url: `${f.base}/mutations/`,
        headers: f.memberHeaders,
        payload: {
          mutations: [
            {
              id: generateId(IdType.Mutation),
              type: 'document.update',
              createdAt,
              data: {
                documentId: page,
                updateId: generateId(IdType.Update),
                createdAt,
                data: encodeState(delta!),
              },
            },
          ],
        },
      });
      expect(response.statusCode, response.body).toBe(200);
      return response.json().results[0].status;
    };
    expect(await submitBody()).toBe(MutationStatus.FORBIDDEN);
    await f.manage({
      action: 'grant.set',
      groupId,
      targetId: space,
      role: 'editor',
    });
    expect(await submitBody()).toBe(MutationStatus.OK);
    const created = await createChild();
    expect(created.response.statusCode, created.response.body).toBe(200);
    expect(created.response.json().results[0].status).toBe(201);
    expect((await f.read(created.nodeId)).statusCode).toBe(200);
    const dbId = generateId(IdType.Database);
    expect(
      await createNode({
        nodeId: dbId,
        rootId: space,
        workspaceId: f.workspace.id,
        userId: f.owner.id,
        attributes: {
          type: 'database',
          parentId: page,
          name: 'Group DB',
          fields: {},
        },
      })
    ).toBe(true);
    const dbUrl = `${f.base}/page-shares/${page}/databases/${dbId}`;
    expect(
      (await app.inject({ url: dbUrl, headers: f.memberHeaders })).statusCode
    ).toBe(200);
    const exportUrl = `${f.base}/page-shares/${page}/export`;
    expect(
      (await app.inject({ url: exportUrl, headers: f.memberHeaders }))
        .statusCode
    ).toBe(200);
    const fileId = generateId(IdType.File);
    expect(
      await createNode({
        nodeId: fileId,
        rootId: space,
        workspaceId: f.workspace.id,
        userId: f.member.id,
        attributes: {
          type: 'file',
          parentId: page,
          name: 'pending.txt',
          originalName: 'pending.txt',
          extension: '.txt',
          mimeType: 'text/plain',
          subtype: 'other',
          size: 4,
          status: FileStatus.Pending,
          version: generateId(IdType.Version),
        },
      })
    ).toBe(true);
    await f.manage({
      action: 'grant.set',
      groupId,
      targetId: space,
      role: 'viewer',
    });
    expect(
      (
        await app.inject({
          method: 'HEAD',
          url: `${f.base}/files/${fileId}/tus`,
          headers: { ...f.memberHeaders, 'tus-resumable': '1.0.0' },
        })
      ).statusCode
    ).toBe(403);
    await f.manage({ action: 'grant.remove', groupId, targetId: space });
    expect(
      (await app.inject({ url: dbUrl, headers: f.memberHeaders })).statusCode
    ).toBe(404);
    expect(
      (await app.inject({ url: exportUrl, headers: f.memberHeaders }))
        .statusCode
    ).toBe(404);
    expect((await createChild()).response.json().results[0].status).toBe(403);
  });
  it('restricts management and membership to the workspace, rejects deny, and renames stable IDs', async () => {
    const f = await fixture();
    expect(
      (
        await f.manage(
          { action: 'create', name: 'forged', description: '' },
          f.memberHeaders
        )
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `${f.base}/groups/`,
          headers: f.memberHeaders,
        })
      ).statusCode
    ).toBe(403);
    const groupId = await f.group('Animation');
    const foreign = await fixture();
    expect(
      (
        await f.manage({
          action: 'member.add',
          groupId,
          targetUserId: foreign.member.id,
        })
      ).statusCode
    ).toBe(404);
    expect(
      (
        await f.manage(
          { action: 'member.add', groupId, targetUserId: f.member.id },
          f.memberHeaders
        )
      ).statusCode
    ).toBe(403);
    expect(
      (
        await foreign.manage({
          action: 'member.add',
          groupId,
          targetUserId: foreign.member.id,
        })
      ).statusCode
    ).toBe(404);
    for (let count = 0; count < 2; count++)
      expect(
        (
          await f.manage({
            action: 'member.add',
            groupId,
            targetUserId: f.member.id,
          })
        ).statusCode
      ).toBe(200);
    expect(
      (
        await f.manage({
          action: 'update',
          groupId,
          name: 'Animators',
          description: 'Department',
        })
      ).statusCode
    ).toBe(200);
    const groups = (
      await app.inject({
        method: 'GET',
        url: `${f.base}/groups/`,
        headers: f.ownerHeaders,
      })
    ).json().groups;
    expect(groups).toEqual([
      {
        id: groupId,
        name: 'Animators',
        description: 'Department',
        members: [{ userId: f.member.id, name: f.member.name }],
      },
    ]);
    const space = await createSpaceNode({
      workspaceId: f.workspace.id,
      userId: f.owner.id,
    });
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `${f.base}/groups/manage`,
          headers: f.ownerHeaders,
          payload: {
            action: 'grant.set',
            groupId,
            targetId: space,
            role: 'deny',
          },
        })
      ).statusCode
    ).toBe(400);
    expect(
      (
        await f.manage(
          { action: 'grant.set', groupId, targetId: space, role: 'editor' },
          f.memberHeaders
        )
      ).statusCode
    ).toBe(404);
    const foreignSpace = await createSpaceNode({
      workspaceId: foreign.workspace.id,
      userId: foreign.owner.id,
    });
    expect(
      (
        await f.manage({
          action: 'grant.set',
          groupId,
          targetId: foreignSpace,
          role: 'viewer',
        })
      ).statusCode
    ).toBe(404);
  });

  it('combines Space grants and updates sync roots through editor, viewer, and revoked states', async () => {
    const f = await fixture();
    const space = await createSpaceNode({
      workspaceId: f.workspace.id,
      userId: f.owner.id,
    });
    const page = await createPageNode({
      workspaceId: f.workspace.id,
      userId: f.owner.id,
      rootId: space,
      parentId: space,
    });
    expect(await canSyncDocument(f.workspace.id, f.owner.id, space, page)).toBe(
      true
    );
    expect(await canSyncDocument(f.workspace.id, f.owner.id, page, page)).toBe(
      false
    );
    const everyone = await f.group('Everyone');
    const animation = await f.group('Animation');
    for (const groupId of [everyone, animation])
      expect(
        (
          await f.manage({
            action: 'member.add',
            groupId,
            targetUserId: f.member.id,
          })
        ).statusCode
      ).toBe(200);
    expect((await f.read(page)).statusCode).toBe(404);
    expect(
      await canSyncDocument(f.workspace.id, f.member.id, space, page)
    ).toBe(false);
    await f.manage({
      action: 'grant.set',
      groupId: everyone,
      targetId: space,
      role: 'viewer',
    });
    expect((await f.read(page)).json().canEdit).toBe(false);
    expect(
      await canSyncDocument(f.workspace.id, f.member.id, space, page)
    ).toBe(true);
    await f.manage({
      action: 'grant.set',
      groupId: animation,
      targetId: space,
      role: 'editor',
    });
    expect((await f.read(page)).json().canEdit).toBe(true);
    expect(await getUserSpaceGroupRoles(f.workspace.id, f.member.id)).toEqual({
      [space]: 'editor',
    });
    expect(await canSyncRoot(f.workspace.id, f.member.id, space)).toBe(true);
    let projection = await database
      .selectFrom('collaborations')
      .selectAll()
      .where('node_id', '=', space)
      .where('collaborator_id', '=', f.member.id)
      .executeTakeFirstOrThrow();
    expect(projection.group_role).toBe('editor');
    const earlierRevision = BigInt(projection.revision);
    await f.manage({
      action: 'member.remove',
      groupId: animation,
      targetUserId: f.member.id,
    });
    expect((await f.read(page)).json().canEdit).toBe(false);
    expect(
      await canSyncDocument(f.workspace.id, f.member.id, space, page)
    ).toBe(true);
    projection = await database
      .selectFrom('collaborations')
      .selectAll()
      .where('node_id', '=', space)
      .where('collaborator_id', '=', f.member.id)
      .executeTakeFirstOrThrow();
    expect(projection.group_role).toBe('viewer');
    expect(BigInt(projection.revision)).toBeGreaterThan(earlierRevision);
    await f.manage({ action: 'delete', groupId: everyone });
    expect((await f.read(page)).statusCode).toBe(404);
    expect(
      await Promise.all([
        canSyncDocument(f.workspace.id, f.member.id, space, page),
        canSyncDocument(f.workspace.id, f.owner.id, space, page),
        canSyncDocument(f.workspace.id, f.owner.id, page, page),
        canSyncDocument(f.workspace.id, f.member.id, space, page),
      ])
    ).toEqual([false, true, false, false]);
    expect(await canSyncRoot(f.workspace.id, f.member.id, space)).toBe(false);
    projection = await database
      .selectFrom('collaborations')
      .selectAll()
      .where('node_id', '=', space)
      .where('collaborator_id', '=', f.member.id)
      .executeTakeFirstOrThrow();
    expect(projection.deleted_at).not.toBeNull();
  });

  it('retains individual permissions when a group source is removed and group permissions when an individual source is removed', async () => {
    const f = await fixture();
    const space = await createSpaceNode({
      workspaceId: f.workspace.id,
      userId: f.owner.id,
    });
    const page = await createPageNode({
      workspaceId: f.workspace.id,
      userId: f.owner.id,
      rootId: space,
      parentId: space,
    });
    const groupId = await f.group('Editors');
    await f.manage({
      action: 'member.add',
      groupId,
      targetUserId: f.member.id,
    });
    await f.manage({
      action: 'grant.set',
      groupId,
      targetId: space,
      role: 'editor',
    });
    const setDirect = (role: 'editor' | 'viewer' | null) =>
      updateNode({
        workspaceId: f.workspace.id,
        userId: f.owner.id,
        nodeId: space,
        updater: (attributes) => {
          if (attributes.type !== 'space') return null;
          if (role) attributes.collaborators[f.member.id] = role;
          else delete attributes.collaborators[f.member.id];
          return attributes;
        },
      });
    expect(await setDirect('viewer')).toBe(true);
    expect((await f.read(page)).json().canEdit).toBe(true);
    expect(await setDirect(null)).toBe(true);
    let projection = await database
      .selectFrom('collaborations')
      .selectAll()
      .where('node_id', '=', space)
      .where('collaborator_id', '=', f.member.id)
      .executeTakeFirstOrThrow();
    expect(projection.deleted_at).toBeNull();
    expect(projection.role).toBe('editor');
    expect(await setDirect('editor')).toBe(true);
    await f.manage({ action: 'grant.remove', groupId, targetId: space });
    expect((await f.read(page)).json().canEdit).toBe(true);
    projection = await database
      .selectFrom('collaborations')
      .selectAll()
      .where('node_id', '=', space)
      .where('collaborator_id', '=', f.member.id)
      .executeTakeFirstOrThrow();
    expect(projection.role).toBe('editor');
    expect(projection.group_role).toBeNull();
    expect(projection.deleted_at).toBeNull();
    await database
      .updateTable('users')
      .set({ status: UserStatus.Removed, role: 'none' })
      .where('id', '=', f.member.id)
      .execute();
    expect((await f.read(page)).statusCode).toBe(403);
    expect(await canSyncRoot(f.workspace.id, f.member.id, space)).toBe(false);
  });

  it('shares a page and children without exposing the Space, siblings or unrelated group memberships', async () => {
    const f = await fixture();
    const space = await createSpaceNode({
      workspaceId: f.workspace.id,
      userId: f.owner.id,
      name: 'Private production',
    });
    const args = {
      workspaceId: f.workspace.id,
      userId: f.owner.id,
      rootId: space,
    };
    const page = await createPageNode({
      ...args,
      parentId: space,
      name: 'Shared spec',
    });
    const child = await createPageNode({
      ...args,
      parentId: page,
      name: 'Child',
    });
    const sibling = await createPageNode({
      ...args,
      parentId: space,
      name: 'Private memo',
    });
    const groupId = await f.group('Partner A');
    const hiddenGroup = await f.group('Partner B');
    await f.manage({
      action: 'member.add',
      groupId,
      targetUserId: f.member.id,
    });
    await f.manage({
      action: 'grant.set',
      groupId,
      targetId: page,
      role: 'editor',
    });
    const read = await f.read(child);
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json().canEdit).toBe(true);
    expect(read.json().location.spaceName).toBeNull();
    expect((await f.read(sibling)).statusCode).toBe(404);
    expect(await canSyncRoot(f.workspace.id, f.member.id, space)).toBe(false);
    const mine = await app.inject({
      method: 'GET',
      url: `${f.base}/page-shares/mine`,
      headers: f.memberHeaders,
    });
    expect(mine.json().pages).toEqual([{ id: page, name: 'Shared spec' }]);
    const ownGrants = await app.inject({
      method: 'GET',
      url: `${f.base}/groups/mine`,
      headers: f.memberHeaders,
    });
    expect(ownGrants.body).not.toContain(hiddenGroup);
    const blockId = generateId(IdType.Block);
    const content = {
      type: 'rich_text',
      blocks: {
        [blockId]: {
          id: blockId,
          type: 'paragraph',
          parentId: child,
          index: 'a0',
          attrs: {},
          content: [{ type: 'text', text: 'Synthetic group edit' }],
        },
      },
    };
    const saved = await app.inject({
      method: 'PUT',
      url: `${f.base}/page-shares/${child}`,
      headers: f.memberHeaders,
      payload: { revision: null, content },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    expect((await f.read(child)).json().content).toEqual(content);
    await f.manage({
      action: 'member.remove',
      groupId,
      targetUserId: f.member.id,
    });
    expect((await f.read(child)).statusCode).toBe(404);
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: `${f.base}/page-shares/${child}`,
          headers: f.memberHeaders,
          payload: { revision: saved.json().revision, content },
        })
      ).statusCode
    ).toBe(403);
  });

  it('checks current authority on an already-open socket and blocks later root data after revocation', async () => {
    const f = await fixture();
    const space = await createSpaceNode({
      workspaceId: f.workspace.id,
      userId: f.owner.id,
    });
    const groupId = await f.group('Readers');
    await f.manage({
      action: 'member.add',
      groupId,
      targetUserId: f.member.id,
    });
    await f.manage({
      action: 'grant.set',
      groupId,
      targetId: space,
      role: 'viewer',
    });
    const emitter = new EventEmitter();
    const sent: unknown[] = [];
    Object.assign(emitter, {
      send: (data: string) => sent.push(JSON.parse(data)),
      close: () => {},
    });
    const socket = new SocketConnection(
      {
        id: 'group-test',
        accountId: f.memberAccount.id,
        deviceId: f.memberDevice.device.id,
        client: {
          ip: '127.0.0.1',
          platform: 'test',
          version: 'test',
          type: 'web',
        },
      },
      emitter as unknown as WebSocket,
      () => {}
    );
    const input = (id: string, cursor = '0') => ({
      type: 'synchronizer.input',
      userId: f.member.id,
      id,
      cursor,
      input: { type: 'node.updates', rootId: space },
    });
    // Await the handler directly to test the same live connection deterministically.
    await (
      socket as unknown as {
        handleSynchronizerInput: (input: unknown) => Promise<void>;
      }
    ).handleSynchronizerInput(input('before'));
    expect(sent.length).toBeGreaterThan(0);
    sent.length = 0;
    await database
      .updateTable('workspaces')
      .set({ status: WorkspaceStatus.Inactive })
      .where('id', '=', f.workspace.id)
      .execute();
    expect(await canSyncRoot(f.workspace.id, f.member.id, space)).toBe(false);
    expect(await getUserSpaceGroupRoles(f.workspace.id, f.member.id)).toEqual(
      {}
    );
    await (
      socket as unknown as {
        handleSynchronizerInput: (input: unknown) => Promise<void>;
      }
    ).handleSynchronizerInput(input('workspace-inactive'));
    expect(sent).toEqual([]);
    await database
      .updateTable('workspaces')
      .set({ status: WorkspaceStatus.Active })
      .where('id', '=', f.workspace.id)
      .execute();
    await (
      socket as unknown as {
        handleSynchronizerInput: (input: unknown) => Promise<void>;
      }
    ).handleSynchronizerInput(input('pending', '999999999999999999'));
    await f.manage({ action: 'grant.remove', groupId, targetId: space });
    await socket.handleEvent({
      type: 'node.updated',
      nodeId: space,
      rootId: space,
      workspaceId: f.workspace.id,
    });
    await (
      socket as unknown as {
        handleSynchronizerInput: (input: unknown) => Promise<void>;
      }
    ).handleSynchronizerInput(input('after'));
    expect(sent).toEqual([]);
  });

  it('keeps legacy nearest individual roles and adds independent group allows without deny', () => {
    const root = {
      id: 'root',
      type: 'space',
      collaborators: { member: 'editor' },
    } as unknown as Node;
    const child = {
      id: 'child',
      type: 'chat',
      collaborators: { member: 'viewer' },
    } as unknown as Node;
    expect(extractNodeRole([root, child], 'member')).toBe('viewer');
    expect(extractNodeRole([root, child], 'member', { root: 'editor' })).toBe(
      'editor'
    );
    expect(extractNodeRole(root, 'member', { root: 'viewer' })).toBe('editor');
  });

  it('discards an older document window when a new cursor supersedes its pending delivery', async () => {
    const f = await fixture();
    const space = await createSpaceNode({
      workspaceId: f.workspace.id,
      userId: f.owner.id,
    });
    const emitter = new EventEmitter();
    const sent: string[] = [];
    Object.assign(emitter, {
      send: (data: string) => sent.push(JSON.parse(data).items[0].cursor),
      close: () => {},
    });
    const socket = new SocketConnection(
      {
        id: 'document-race',
        accountId: f.ownerAccount.id,
        deviceId: f.ownerDevice.device.id,
        client: {
          ip: '127.0.0.1',
          platform: 'test',
          version: 'test',
          type: 'web',
        },
      },
      emitter as unknown as WebSocket,
      () => {}
    );
    const request = (cursor: string) =>
      (
        socket as unknown as {
          handleSynchronizerInput: (
            input: SynchronizerInputMessage
          ) => Promise<void>;
        }
      ).handleSynchronizerInput({
        type: 'synchronizer.input',
        id: 'documents',
        userId: f.owner.id,
        cursor,
        input: { type: 'document.updates', rootId: space },
      });
    const event = {
      type: 'document.update.created' as const,
      documentId: 'document',
      rootId: space,
      workspaceId: f.workspace.id,
    };
    const output = (cursor: string) => ({
      type: 'synchronizer.output' as const,
      id: 'documents',
      userId: f.owner.id,
      items: [
        {
          cursor,
          data: {
            id: 'update',
            documentId: 'document',
            data: '',
            revision: cursor,
            createdBy: f.owner.id,
            createdAt: new Date().toISOString(),
            mergedUpdates: null,
          },
        },
      ],
    });
    let resume!: () => void;
    const held = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const fetch = vi
      .spyOn(DocumentUpdateSynchronizer.prototype, 'fetchData')
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(output('101'));
    const fetchOnEvent = vi
      .spyOn(DocumentUpdateSynchronizer.prototype, 'fetchDataFromEvent')
      .mockImplementationOnce(async () => {
        await held;
        return output('1');
      });
    try {
      await request('0');
      const pendingEvent = socket.handleEvent(event);
      expect(fetchOnEvent).toHaveBeenCalledTimes(1);
      await request('100');
      resume();
      await pendingEvent;
      expect(sent).toEqual(['101']);
      await socket.handleEvent(event);
      expect(fetchOnEvent).toHaveBeenCalledTimes(1);
    } finally {
      resume();
      fetch.mockRestore();
      fetchOnEvent.mockRestore();
    }
  });

  it('routes document events only to matching views and shares one window per notification', async () => {
    const router = new DocumentUpdateRouter();
    const rootId = generateId(IdType.Space);
    const documentId = generateId(IdType.Record);
    const pageId = generateId(IdType.Page);
    const viewer = vi.fn(async (_event, _windows) => {});
    const peer = vi.fn(async (_event, _windows) => {});
    const elsewhere = vi.fn(async () => {});
    const closed = vi.fn(async () => {});
    const root = vi.fn(async () => {});
    const recordActivity = vi.fn(async () => {});
    const scoped = { type: 'document.scoped.updates' as const, documentId, rootId };
    router.subscribe('workspace', scoped, viewer);
    router.subscribe('workspace', scoped, peer);
    router.subscribe('different-workspace', scoped, elsewhere);
    router.subscribe('workspace', { ...scoped, documentId: pageId }, elsewhere);
    router.subscribe('workspace', { type: 'document.updates', rootId }, root);
    router.subscribe('workspace', { type: 'record.activity', rootId }, recordActivity);
    const unsubscribe = router.subscribe('workspace', scoped, closed);
    unsubscribe?.();

    const event = {
      type: 'document.update.created' as const,
      workspaceId: 'workspace',
      rootId,
      documentId,
    };
    await router.publish(event);
    expect(viewer).toHaveBeenCalledTimes(1);
    expect(peer).toHaveBeenCalledTimes(1);
    const windows = viewer.mock.calls[0]?.[1];
    expect(windows).toBeDefined();
    expect(peer.mock.calls[0]?.[1]).toBe(windows);
    expect(root).toHaveBeenCalledTimes(1);
    expect(recordActivity).toHaveBeenCalledTimes(1);
    expect(elsewhere).not.toHaveBeenCalled();
    expect(closed).not.toHaveBeenCalled();

    await router.publish(event);
    expect(viewer.mock.calls[1]?.[1]).not.toBe(windows);
    await router.publish({ ...event, documentId: pageId });
    expect(viewer).toHaveBeenCalledTimes(2);
    expect(elsewhere).toHaveBeenCalledTimes(1);
    expect(root).toHaveBeenCalledTimes(3);
    expect(recordActivity).toHaveBeenCalledTimes(2);
  });
});
