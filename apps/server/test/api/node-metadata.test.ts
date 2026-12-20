import { afterAll, expect, it } from 'vitest';
import { z } from 'zod/v4';

import {
  generateId,
  IdType,
  MutationStatus,
  pageAttributesSchema,
  type PageAttributes,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import { fetchNodeUpdates } from '@colanode/server/lib/nodes';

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

it('validates raw metadata mutations and preserves current metadata on an old client edit', async () => {
  const account = await createAccount();
  const workspace = await createWorkspace({ createdBy: account.id });
  const member = await createUser({
    workspaceId: workspace.id,
    account,
    role: 'owner',
  });
  const root = await createSpaceNode({
    workspaceId: workspace.id,
    userId: member.id,
  });
  const { token } = await createDevice({ accountId: account.id });
  const url = `/client/v1/workspaces/${workspace.id}/mutations`;
  const nodeId = generateId(IdType.Page);
  const initial: PageAttributes = {
    type: 'page',
    parentId: root,
    name: 'Original',
    metadata: { 'notion.id': 'source-id' },
  };
  const send = async (
    type: 'node.create' | 'node.update',
    id: string,
    data: Uint8Array
  ) => {
    const updateId = generateId(IdType.Update);
    const createdAt = new Date().toISOString();
    const response = await app.inject({
      method: 'POST',
      url,
      headers: buildAuthHeader(token),
      payload: {
        mutations: [
          {
            type,
            id: generateId(IdType.Mutation),
            createdAt,
            data: { nodeId: id, updateId, createdAt, data: encodeState(data) },
          },
        ],
      },
    });
    expect(response.statusCode).toBe(200);
    return { status: response.json().results[0].status, updateId };
  };
  const original = new YDoc();
  original.update(pageAttributesSchema, initial);
  expect((await send('node.create', nodeId, original.getState())).status).toBe(
    MutationStatus.CREATED
  );

  // A caller can construct a raw CRDT update without the shared schema.
  const looseSchema = z.object({
    type: z.literal('page'),
    parentId: z.string(),
    name: z.string(),
    metadata: z.record(z.string(), z.string()),
  });
  const invalidMetadata = { 'too-long': 'x'.repeat(1025) };
  const invalid = new YDoc();
  invalid.update(looseSchema, { ...initial, metadata: invalidMetadata });
  const rejectedId = generateId(IdType.Page);
  const rejected = await send('node.create', rejectedId, invalid.getState());
  expect(rejected.status).toBe(MutationStatus.FORBIDDEN);
  expect(
    await database
      .selectFrom('nodes')
      .select('id')
      .where('id', '=', rejectedId)
      .executeTakeFirst()
  ).toBeUndefined();
  expect(
    await database
      .selectFrom('node_updates')
      .select('id')
      .where('id', '=', rejected.updateId)
      .executeTakeFirst()
  ).toBeUndefined();

  const invalidEdit = new YDoc(original.getState());
  const invalidDelta = invalidEdit.update(looseSchema, {
    ...initial,
    metadata: Object.fromEntries(
      Array.from({ length: 65 }, (_, index) => ['key' + index, 'v'])
    ),
  })!;
  expect((await send('node.update', nodeId, invalidDelta)).status).toBe(
    MutationStatus.FORBIDDEN
  );

  // A newer client adds a key while a legacy editor is open on the original
  // state. The old schema replaces the unknown CRDT map with a stale object.
  const modern = new YDoc(original.getState());
  const metadata = {
    ...initial.metadata,
    'notion.url': 'https://example.invalid/source-id',
  };
  const modernDelta = modern.update(pageAttributesSchema, {
    ...initial,
    metadata,
  })!;
  expect((await send('node.update', nodeId, modernDelta)).status).toBe(
    MutationStatus.OK
  );

  const oldSchema = z.object({
    type: z.literal('page'),
    name: z.string(),
    parentId: z.string(),
  });
  const oldClient = new YDoc(original.getState());
  const legacyDelta = oldClient.update(oldSchema, {
    ...initial,
    name: 'Renamed while offline',
  })!;
  expect(oldClient.hasRecord('metadata')).toBe(false);
  expect((await send('node.update', nodeId, legacyDelta)).status).toBe(
    MutationStatus.OK
  );

  const current = await database
    .selectFrom('nodes')
    .select('attributes')
    .where('id', '=', nodeId)
    .executeTakeFirstOrThrow();
  expect(current.attributes).toMatchObject({
    name: 'Renamed while offline',
    metadata,
  });
  const synchronized = new YDoc(
    (await fetchNodeUpdates(nodeId)).map((row) => row.data)
  );
  expect(synchronized.hasRecord('metadata')).toBe(true);
  expect(synchronized.getObject()).toMatchObject({
    name: 'Renamed while offline',
    metadata,
  });

  const missingMetadata = synchronized.update(oldSchema, {
    type: 'page',
    name: 'Edited from an old snapshot',
    parentId: root,
  })!;
  expect(synchronized.hasRecord('metadata')).toBe(false);
  expect((await send('node.update', nodeId, missingMetadata)).status).toBe(
    MutationStatus.OK
  );
  const preserved = await database
    .selectFrom('nodes')
    .select('attributes')
    .where('id', '=', nodeId)
    .executeTakeFirstOrThrow();
  expect(preserved.attributes).toMatchObject({
    name: 'Edited from an old snapshot',
    metadata,
  });
});
