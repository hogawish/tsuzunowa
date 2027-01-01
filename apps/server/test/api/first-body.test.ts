import { afterAll, beforeAll, expect, it } from 'vitest';

import {
  BODY_FORM,
  generateId,
  IdType,
  MutationStatus,
  type RichTextContent,
  richTextContentSchema,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import { updateDocument } from '@colanode/server/lib/documents';
import { DocumentUpdateSynchronizer } from '@colanode/server/synchronizers/document-updates';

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
beforeAll(async () => {
  await app.ready();
});
afterAll(() => app.close());

const texts = (content: unknown) =>
  Object.values(richTextContentSchema.parse(content).blocks)
    .map((block) => block.content?.[0]?.text)
    .sort();

it('keeps what two devices write in a page that was never saved', async () => {
  const account = await createAccount({ email: 'first-body@example.com' });
  const workspace = await createWorkspace({ createdBy: account.id });
  const user = await createUser({
    workspaceId: workspace.id,
    account,
    role: 'owner',
  });
  const { token } = await createDevice({ accountId: account.id });
  const seed = { workspaceId: workspace.id, userId: user.id };
  const rootId = await createSpaceNode(seed);

  const add = (
    page: string,
    content: RichTextContent | null,
    text: string
  ): RichTextContent => {
    const id = generateId(IdType.Block);
    return {
      type: 'rich_text',
      blocks: {
        ...content?.blocks,
        [id]: {
          id,
          parentId: page,
          index: 'a0',
          type: 'paragraph',
          content: [{ type: 'text', text }],
        },
      },
    };
  };
  const send = async (documentId: string, update: Uint8Array) => {
    const createdAt = new Date().toISOString();
    const response = await app.inject({
      method: 'POST',
      url: `/client/v1/workspaces/${workspace.id}/mutations`,
      headers: buildAuthHeader(token),
      payload: {
        mutations: [
          {
            id: generateId(IdType.Mutation),
            createdAt,
            type: 'document.update',
            data: {
              documentId,
              updateId: generateId(IdType.Update),
              createdAt,
              data: encodeState(update),
              form: BODY_FORM,
            },
          },
        ],
      },
    });
    expect([MutationStatus.OK, MutationStatus.CREATED]).toContain(
      response.json().results[0].status
    );
  };
  /** What the server has for a device that asks from this place on. */
  const receive = async (documentId: string, device: YDoc) => {
    const output = await new DocumentUpdateSynchronizer(
      'first-body',
      {
        userId: user.id,
        workspaceId: workspace.id,
        accountId: account.id,
        deviceId: generateId(IdType.Device),
      },
      { type: 'document.scoped.updates.text', rootId, documentId },
      '0'
    ).fetchData();
    for (const { data } of output!.items) device.applyUpdate(data.data);
    return texts(device.getObject());
  };

  // Which one Yjs prefers depends on the random ids of the devices.
  for (let round = 0; round < 6; round++) {
    const page = await createPageNode({ ...seed, parentId: rootId, rootId });
    const one = new YDoc();
    const two = new YDoc();
    const fromOne = one.update(richTextContentSchema, add(page, null, 'one'))!;
    const fromTwo = two.update(richTextContentSchema, add(page, null, 'two'))!;
    await send(page, fromOne);
    await send(page, fromTwo);
    // As an agent does.
    await updateDocument({
      documentId: page,
      userId: user.id,
      workspaceId: workspace.id,
      updater: (content) => add(page, content as RichTextContent, 'three'),
    });

    const all = ['one', 'three', 'two'];
    const stored = await database
      .selectFrom('documents')
      .select('content')
      .where('id', '=', page)
      .executeTakeFirstOrThrow();
    expect(texts(stored.content)).toEqual(all);
    for (const device of [one, two, new YDoc()])
      expect(await receive(page, device)).toEqual(all);
  }
});
