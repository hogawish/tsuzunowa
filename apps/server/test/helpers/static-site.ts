import { randomBytes } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';

import type { FastifyInstance, InjectOptions } from 'fastify';
import { expect } from 'vitest';

import {
  type Block,
  generateId,
  IdType,
  type NodeAttributes,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { createDocument } from '@colanode/server/lib/documents';
import { createNode } from '@colanode/server/lib/nodes';
import { storage } from '@colanode/server/lib/storage';

import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createPageNode,
  createSpaceNode,
  createUser,
  createWorkspace,
} from './seed';

/** Everything in an archive. */
export const unpack = (zip: Buffer) => {
  let at = zip.readUInt32LE(
    zip.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6])) + 16
  );
  const files = new Map<string, Buffer>();
  while (zip.readUInt32LE(at) === 0x02014b50) {
    const nameLength = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    const start =
      local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    files.set(
      zip.toString('utf8', at + 46, at + 46 + nameLength),
      inflateRawSync(zip.subarray(start, start + zip.readUInt32LE(at + 20)))
    );
    at += 46 + nameLength + zip.readUInt16LE(at + 30);
  }
  return files;
};
export const textOf = (zip: Buffer) =>
  [...unpack(zip)].map((file) => file.join('\n')).join('\n');

export const setupSite = async (app: FastifyInstance) => {
  // The limits for requests count by address.
  const remoteAddress = ['127', ...randomBytes(3)].join('.');
  const inject = (options: InjectOptions) =>
    app.inject({ ...options, remoteAddress });
  const account = await createAccount({ name: 'Named Person' });
  const workspace = await createWorkspace({ createdBy: account.id });
  const user = await createUser({
    workspaceId: workspace.id,
    account,
    role: 'owner',
  });
  await createUser({
    workspaceId: workspace.id,
    account: await createAccount({ name: 'Absent Person' }),
    role: 'collaborator',
  });
  const client = buildAuthHeader(
    (await createDevice({ accountId: account.id })).token
  );
  const owner = { workspaceId: workspace.id, userId: user.id };
  const space = await createSpaceNode(owner);
  const otherSpace = await createSpaceNode(owner);
  const add = async (
    type: IdType,
    attributes: object,
    rootId = space
  ): Promise<string> => {
    const nodeId = generateId(type);
    const created = await createNode({
      ...owner,
      nodeId,
      rootId,
      attributes: attributes as NodeAttributes,
    });
    expect(created).toBeTruthy();
    return nodeId;
  };
  const addDatabase = async (parentId: string, name: string, rootId = space) =>
    add(
      IdType.Database,
      {
        type: 'database',
        parentId,
        name,
        fields: {
          state: { id: 'state', type: 'text', name: 'State', index: 'a0' },
          person: {
            id: 'person',
            type: 'collaborator',
            name: 'Assignee',
            index: 'a1',
          },
        },
      },
      rootId
    );
  const addRow = (
    databaseId: string,
    name: string,
    state: string,
    root = space
  ) =>
    add(
      IdType.Record,
      {
        type: 'record',
        parentId: databaseId,
        databaseId,
        name,
        fields: {
          state: { type: 'text', value: state },
          person: { type: 'string_array', value: [user.id] },
        },
      },
      root
    );
  const addView = (databaseId: string, filters: object, root = space) =>
    add(
      IdType.DatabaseView,
      {
        type: 'database_view',
        parentId: databaseId,
        name: 'Open ones',
        index: 'a0',
        layout: 'table',
        filters,
      },
      root
    );

  const page = await createPageNode({
    ...owner,
    rootId: space,
    parentId: space,
    name: 'Handbook',
  });
  const child = await createPageNode({
    ...owner,
    rootId: space,
    parentId: page,
    name: 'Child page',
  });
  const table = await addDatabase(page, 'Tasks');
  const view = await addView(table, {
    f: {
      id: 'f',
      type: 'field',
      fieldId: 'state',
      operator: 'is_equal_to',
      value: 'open',
    },
  });
  const row = await addRow(table, 'Shown row', 'open');
  await addRow(table, 'Concealed row', 'shut');
  const elsewhere = await addDatabase(otherSpace, 'Elsewhere', otherSpace);
  await addView(elsewhere, {}, otherSpace);
  await addRow(elsewhere, 'Row elsewhere', 'open', otherSpace);

  const issue = async (spaceId: string) => {
    const response = await inject({
      method: 'POST',
      url: '/client/v1/accounts/agent-keys',
      headers: client,
      payload: {
        workspaceId: workspace.id,
        name: 'export test',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        scopes: { [spaceId]: 'read' },
      },
    });
    expect(response.statusCode, response.body).toBe(201);
    return {
      id: response.json().id as string,
      headers: buildAuthHeader(response.json().token),
    };
  };
  const agentBase = `/agent/v1/workspaces/${workspace.id}`;
  const clientBase = `/client/v1/workspaces/${workspace.id}`;

  const upload = async (name: string, bytes: Buffer) => {
    const id = await add(IdType.File, {
      type: 'file',
      subtype: 'other',
      parentId: page,
      name,
      originalName: name,
      mimeType: 'text/plain',
      extension: '.txt',
      size: bytes.length,
      version: '1',
      status: 0,
    });
    const url = `${clientBase}/files/${id}/tus`;
    const tus = { ...client, 'Tus-Resumable': '1.0.0' };
    expect(
      (
        await inject({
          method: 'POST',
          url,
          headers: { ...tus, 'Upload-Length': String(bytes.length) },
        })
      ).statusCode
    ).toBeLessThan(300);
    expect(
      (
        await inject({
          method: 'PATCH',
          url,
          headers: {
            ...tus,
            'Upload-Offset': '0',
            'Content-Type': 'application/offset+octet-stream',
          },
          payload: bytes,
        })
      ).statusCode
    ).toBeLessThan(300);
    return id;
  };
  const kept = await upload('kept.txt', Buffer.from('attachment content'));
  const lost = await upload('lost.txt', Buffer.from('lost content'));
  const { path } = await database
    .selectFrom('uploads')
    .select('path')
    .where('file_id', '=', lost)
    .executeTakeFirstOrThrow();
  await storage.delete(path);

  const block = (id: string, type: string, extra: object = {}): Block =>
    ({ id, type, parentId: page, index: 'a0', ...extra }) as Block;
  const linked = generateId(IdType.Block);
  const mention = generateId(IdType.Block);
  await createDocument({
    ...owner,
    nodeId: page,
    content: {
      type: 'rich_text',
      blocks: {
        [mention]: block(mention, 'paragraph', {
          content: [
            { type: 'text', text: 'Ask ' },
            {
              type: 'mention',
              attrs: { id: 'm', target: user.id, name: 'Named Person' },
            },
          ],
        }),
        [kept]: block(kept, 'file', { index: 'a1' }),
        [lost]: block(lost, 'file', { index: 'a2' }),
        [table]: block(table, 'database', { index: 'a3' }),
        [linked]: block(linked, 'database', {
          index: 'a4',
          attrs: { inline: true, sourceDatabaseId: elsewhere },
        }),
      },
    },
  });

  return {
    add,
    addRow,
    upload,
    space,
    table,
    view,
    inject,
    client,
    owner,
    page,
    child,
    row,
    kept,
    lost,
    otherSpace,
    issue,
    key: await issue(space),
    agentBase,
    clientBase,
  };
};
export type SiteFixture = Awaited<ReturnType<typeof setupSite>>;
